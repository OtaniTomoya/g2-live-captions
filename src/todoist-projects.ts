import { z } from 'zod'
import { backupCredential } from './backup-credential'
import { containsStoredKey, escapedStoredKey, type Settings, todoistKeyConflict, todoistToken } from './config'
import { abortable } from './llm/client'
import { TODOIST_API } from './providers'
import { limitedBody } from './search'
import { SECRET_FORMATS } from './secret-formats'

const endpoint = TODOIST_API + '/api/v1/projects'
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)
const project = z.object({
  id,
  name: z.string().min(1).max(1024),
  is_shared: z.literal(false),
  is_archived: z.literal(false),
  is_deleted: z.literal(false),
  is_frozen: z.literal(false),
  workspace_id: z.null().optional(),
  inbox_project: z.boolean(),
  access: z.null(),
  role: z.literal('READ_WRITE'),
})
const response = z.object({
  results: z.array(z.looseObject({ id })).max(100),
  next_cursor: z
    .string()
    .regex(/^[!-~]{1,2048}$/)
    .nullish(),
})
type Source = {
  token: string
  account: string
  settings: Settings
  signal: AbortSignal
  current: () => boolean
  verifyTodoist: (expected: Settings) => Promise<boolean>
}
type Failure = { error: 'access' | 'cancelled' | 'rate' | 'changed' | 'unavailable' | 'unsafe' }
type Choice = {
  matches: (selected?: string) => boolean
  title: string
  position: number
  confirm: () => Promise<{ account: string; list: string } | Failure>
}
type Page = { items: Choice[]; unsupported: number; incomplete: boolean; next?: () => Promise<Page | Failure> }
export function todoistProjects(source: Source) {
  return discovery(source, false)
}
export async function probeTodoist(source: Source) {
  const page = await discovery(source, true)()
  return 'error' in page ? page : { connected: true as const }
}
function discovery({ token, account, settings, signal, current, verifyTodoist }: Source, probe: boolean) {
  const active = () =>
    !signal.aborted &&
    !settings.privateMode &&
    current() &&
    (probe ? settings.todoist === null : settings.todoist?.generation === account && settings.todoist.apiKey === token)
  const unsafe = (s: string) =>
    s.includes(token) ||
    containsStoredKey(s, settings) ||
    escapedStoredKey(s, settings) ||
    SECRET_FORMATS.some((re) => s.search(re) >= 0)
  const eligible = (raw: unknown) => {
    const parsed = project.safeParse(raw)
    if (!parsed.success) return
    const { name } = parsed.data
    const visible = name.replace(/[\s\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu, '')
    if (
      !visible ||
      unsafe(visible) ||
      unsafe(name) ||
      backupCredential(name, settings) ||
      /[\p{Cc}\p{Bidi_Control}]/u.test(name)
    )
      return
    return parsed.data
  }
  function fail(error: unknown): Failure {
    if (!active()) return { error: 'cancelled' }
    switch (error) {
      case 'cancelled':
      case 'access':
      case 'rate':
      case 'changed':
      case 'unsafe':
        return { error }
      default:
        return { error: 'unavailable' }
    }
  }
  async function read(path: URL) {
    if (!active() || !(await verifyTodoist(settings)) || !active()) throw 'cancelled'
    if (
      !z.uuidv4().safeParse(account).success ||
      !todoistToken.safeParse(token).success ||
      todoistKeyConflict(token, settings) ||
      unsafe(path.href)
    )
      throw 'unsafe'
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)])
    const res = await abortable(
      fetch(path.href, {
        method: 'GET',
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: deadline,
        headers: { Authorization: 'Bearer ' + token },
      }),
      deadline,
    )
    if (!active() || res.redirected || res.status !== 200) {
      void res.body?.cancel().catch(() => {})
      if (res.status === 401 || res.status === 403) throw 'access'
      if (res.status === 429) throw 'rate'
      if (res.status === 404) throw 'changed'
      throw 'unavailable'
    }
    const data: unknown = await abortable(limitedBody(res, deadline).json(), deadline)
    if (!active() || !(await verifyTodoist(settings)) || !active()) throw 'cancelled'
    return data
  }
  function choice(item: z.infer<typeof project>, position: number): Choice {
    return {
      matches: (selected) => selected === item.id,
      title: item.name,
      position,
      async confirm() {
        try {
          const checked = eligible(await read(new URL(endpoint + '/' + item.id)))
          if (!active() || !checked || checked.id !== item.id || checked.name !== item.name) throw 'changed'
          return { account, list: item.id }
        } catch (error) {
          return fail(error)
        }
      },
    }
  }
  async function load(cursor?: string, prior = new Set<string>(), seen = new Set<string>()): Promise<Page | Failure> {
    try {
      const url = new URL(endpoint)
      url.searchParams.set('limit', '100')
      if (cursor) url.searchParams.set('cursor', cursor)
      const { results, next_cursor: next } = response.parse(await read(url))
      if (!active()) throw 'cancelled'
      const ids = new Set(prior)
      const items: Choice[] = []
      for (const row of results) {
        if (ids.has(row.id)) throw 'changed'
        if (unsafe(row.id)) throw 'unsafe'
        ids.add(row.id)
        const item = eligible(row)
        if (item) items.push(choice(item, ids.size))
      }
      if (next && (unsafe(next) || seen.has(next))) throw 'unsafe'
      const incomplete = !!next && seen.size >= 99
      return {
        items,
        unsupported: results.length - items.length,
        incomplete,
        ...(next && !incomplete ? { next: () => load(next, ids, new Set(seen).add(next)) } : {}),
      }
    } catch (error) {
      return fail(error)
    }
  }
  return () => load()
}
