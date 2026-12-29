import { z } from 'zod'
import { backupCredential } from './backup-credential'
import { type Failure, type Source, taskReader } from './google-task-read'
import { TASKS_API } from './providers'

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
function sameView(source: Source, access: Source) {
  return (
    source.account === access.account &&
    source.signal === access.signal &&
    source.settings === access.settings &&
    taskReader(access).live()
  )
}
function candidates(source: Source) {
  const { token, settings, account } = source
  const { unsafe } = taskReader(source)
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
      async confirm(access = source) {
        const { live, get, unsafe, failure } = taskReader(access)
        if (!sameView(source, access)) return failure('cancelled')
        if (unsafe(id) || unsafe(title)) return failure('unsafe')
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
  return candidate
}
export async function googleDefaultList(source: Source) {
  const { get, live, failure } = taskReader(source)
  try {
    const item = list.parse(await get(endpoint + '/@default'))
    if (!live()) throw 'cancelled'
    return { id: item.id, title: candidates(source)(item, 1).title }
  } catch (error) {
    return failure(error)
  }
}
export async function googleListName(source: Source, id: string) {
  const { get, live, unsafe, failure } = taskReader(source)
  try {
    if (!list.shape.id.safeParse(id).success || unsafe(id)) throw 'unsafe'
    const item = list.parse(await get(endpoint + '/' + id))
    if (!live() || item.id !== id) throw 'changed'
    return { title: candidates(source)(item, 1).title }
  } catch (error) {
    return failure(error)
  }
}
export function googleTaskLists(source: Source) {
  async function load(
    access: Source,
    cursor?: string,
    seen = new Set<string>(),
    tokens = new Set<string>(),
  ): Promise<
    | { error: Failure }
    | {
        items: ReturnType<ReturnType<typeof candidates>>[]
        incomplete: boolean
        next?: (renewed?: Source) => ReturnType<typeof load>
      }
  > {
    if (!sameView(source, access)) return { error: 'cancelled' }
    const candidate = candidates(access)
    const { live, get, unsafe, failure } = taskReader(access)
    try {
      if (cursor && unsafe(cursor)) throw 'unsafe'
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
          ? { next: (renewed = access) => load(renewed, nextPageToken, ids, new Set(tokens).add(nextPageToken)) }
          : {}),
      }
    } catch (error) {
      return failure(error)
    }
  }
  return () => load(source)
}
