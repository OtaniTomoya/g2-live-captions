import { z } from 'zod'
import { backupCredential } from './backup-credential'
import { containsAccess } from './calendar'
import { containsStoredKey, escapedStoredKey, type Settings, validResetId } from './config'
import { abortable } from './llm/client'
import { TASKS_API } from './providers'
import { limitedBody } from './search'

const endpoint = TASKS_API + '/tasks/v1/users/@me/lists'
const list = z.object({ id: z.string().regex(/^[a-zA-Z0-9_-]{1,512}$/), title: z.string().min(1).max(1024) })
const page = z.object({
  kind: z.literal('tasks#taskLists'),
  items: z.array(list).max(100).default([]),
  nextPageToken: z
    .string()
    .regex(/^[!-~]{1,2048}$/)
    .optional(),
})
type Source = {
  account: string
  token: string
  settings: Settings
  signal: AbortSignal
  current: (account: string) => boolean
}
type Failure = 'cancelled' | 'access' | 'rate' | 'unavailable' | 'changed' | 'unsafe'

export function googleTaskLists({ account, token, settings, signal, current }: Source) {
  const live = () => !signal.aborted && !settings.privateMode && current(account)
  const unsafe = (value: string) =>
    containsAccess(value, token) || containsStoredKey(value, settings) || escapedStoredKey(value, settings)
  async function get(url: string) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)])
    if (!live()) throw 'cancelled'
    if (!validResetId(account) || !token || unsafe(url)) throw 'unsafe'
    const response = await abortable(
      fetch(url, {
        signal: deadline,
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        headers: { Authorization: 'Bearer ' + token },
      }),
      deadline,
    )
    if (!live() || response.redirected || response.status !== 200) {
      void response.body?.cancel().catch(() => {})
      if (!live()) throw 'cancelled'
      if (response.status === 401 || response.status === 403) throw 'access'
      if (response.status === 429) throw 'rate'
      if (response.status === 404) throw 'changed'
      throw 'unavailable'
    }
    const data = await abortable(limitedBody(response, deadline).json(), deadline)
    if (!live()) throw 'cancelled'
    return data
  }
  function failure(error: unknown): { error: Failure } {
    if (!live()) return { error: 'cancelled' }
    switch (error) {
      case 'access':
      case 'rate':
      case 'changed':
      case 'unsafe':
      case 'cancelled':
        return { error }
      default:
        return { error: 'unavailable' }
    }
  }
  function candidate({ id, title }: z.infer<typeof list>, position: number) {
    const visible = title.replace(/[\s\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu, '')
    if (
      unsafe(id) ||
      unsafe(title) ||
      backupCredential(title, settings) ||
      !visible ||
      visible.includes(token) ||
      /[\p{Cc}\p{Bidi_Control}]/u.test(title)
    )
      throw 'unsafe'
    return {
      title,
      position,
      matches: (selected?: string) => selected === id,
      async confirm() {
        try {
          const result = list.parse(await get(endpoint + '/' + id))
          if (!live()) throw 'cancelled'
          if (result.id !== id || result.title !== title) throw 'changed'
          return { account, list: id }
        } catch (error) {
          return failure(error)
        }
      },
    }
  }
  async function load(
    cursor?: string,
    seen = new Set<string>(),
    tokens = new Set<string>(),
  ): Promise<
    | { error: Failure }
    | { items: ReturnType<typeof candidate>[]; incomplete: boolean; next?: () => ReturnType<typeof load> }
  > {
    try {
      const url = new URL(endpoint)
      url.searchParams.set('maxResults', '100')
      if (cursor) url.searchParams.set('pageToken', cursor)
      const { items, nextPageToken } = page.parse(await get(url.href))
      if (!live()) throw 'cancelled'
      const ids = new Set(seen)
      for (const { id } of items) {
        if (ids.has(id)) throw 'changed'
        ids.add(id)
      }
      if (nextPageToken && (unsafe(nextPageToken) || tokens.has(nextPageToken))) throw 'unsafe'
      const incomplete = !!nextPageToken && tokens.size >= 99
      return {
        incomplete,
        items: items.map((item, index) => candidate(item, seen.size + index + 1)),
        ...(nextPageToken && !incomplete
          ? { next: () => load(nextPageToken, ids, new Set(tokens).add(nextPageToken)) }
          : {}),
      }
    } catch (error) {
      return failure(error)
    }
  }
  return () => load()
}
