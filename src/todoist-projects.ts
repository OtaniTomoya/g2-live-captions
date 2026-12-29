import { z } from 'zod'
import { backupCredential } from './backup-credential'
import { type Settings, todoistKeyConflict, todoistToken } from './config'
import { abortable } from './llm/client'
import { TODOIST_API } from './providers'
import { limitedBody } from './search'
import type { Selection } from './task-links'
import { latestDeletion, todoistTimes } from './todoist-history'
import {
  type Interval,
  todoistId as id,
  todoistObservation,
  unsafeTodoist,
  validCompletionRow,
  validInterval,
} from './todoist-observation'

const endpoint = TODOIST_API + '/api/v1/projects'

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
type Page<T> = { items: T[]; unsupported: number; incomplete: boolean; next?: () => Promise<Page<T> | Failure> }
export function todoistProjects(source: Source) {
  return discovery(source, false)
}
export async function probeTodoist(source: Source) {
  const page = await discovery(source, true)()
  return 'error' in page ? page : { connected: true as const }
}
function reader({ token, account, settings, signal, current, verifyTodoist }: Source, probe: boolean) {
  const active = () =>
    !signal.aborted &&
    !settings.privateMode &&
    current() &&
    (probe ? settings.todoist === null : settings.todoist?.generation === account && settings.todoist.apiKey === token)
  const unsafe = (s: string) => unsafeTodoist(s, settings, token)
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
    return request(path)
  }
  async function request(path: URL, body?: string) {
    if (!active() || (body !== undefined && (probe || unsafe(body)))) throw 'unsafe'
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
        method: body === undefined ? 'GET' : 'POST',
        ...(body !== undefined && { body }),
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: deadline,
        headers: {
          Authorization: 'Bearer ' + token,
          ...(body !== undefined && { 'Content-Type': 'application/json' }),
        },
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
  function pages<T>(
    fetchPage: (cursor?: string) => Promise<unknown>,
    convert: (row: z.infer<typeof response>['results'][number], position: number) => Promise<T | undefined>,
  ) {
    async function load(
      cursor?: string,
      prior = new Set<string>(),
      seen = new Set<string>(),
    ): Promise<Page<T> | Failure> {
      try {
        const { results, next_cursor: next } = response.parse(await fetchPage(cursor))
        if (!active()) throw 'cancelled'
        const ids = new Set(prior)
        const items: T[] = []
        for (const row of results) {
          if (ids.has(row.id)) throw 'changed'
          if (unsafe(row.id)) throw 'unsafe'
          ids.add(row.id)
          const item = await convert(row, ids.size)
          if (!active()) throw 'cancelled'
          if (item) items.push(item)
        }
        if (next && (unsafe(next) || seen.has(next))) throw 'unsafe'
        if (!active() || !(await verifyTodoist(settings)) || !active()) throw 'cancelled'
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

  const insert = (body: string) => request(new URL(TODOIST_API + '/api/v1/tasks'), body)
  function update(remote: string, body: string) {
    if (!id.safeParse(remote).success || unsafe(remote)) throw 'unsafe'
    return request(new URL(TODOIST_API + '/api/v1/tasks/' + remote), body)
  }
  return { active, unsafe, read, fail, pages, eligible, insert, update }
}
function discovery(source: Source, probe: boolean) {
  const { active, read, fail, pages, eligible } = reader(source, probe)
  const { account } = source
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

  return pages(
    (cursor) => {
      const url = new URL(endpoint)
      url.searchParams.set('limit', '100')
      if (cursor) url.searchParams.set('cursor', cursor)
      return read(url)
    },
    async (row, position) => {
      const item = eligible(row)
      if (item) return choice(item, position)
    },
  )
}

type Item = NonNullable<Awaited<ReturnType<typeof todoistObservation>>>
export function todoistItems(source: Source, selection: Selection, selected: () => Promise<Selection | undefined>) {
  const { account, list, generation, service } = selection
  const { settings, verifyTodoist } = source
  async function verified() {
    if (service !== 'todoist' || account !== source.account || !(await verifyTodoist(settings))) return false
    const current = await selected()
    return (
      current?.service === service &&
      current.generation === generation &&
      current.account === account &&
      current.list === list
    )
  }
  const { active, unsafe, read, fail, pages, eligible, insert, update } = reader(
    { ...source, verifyTodoist: verified },
    false,
  )
  async function personal(expectedName?: string) {
    if (!id.safeParse(list).success || unsafe(list)) throw 'unsafe'
    const item = eligible(await read(new URL(endpoint + '/' + list)))
    if (!item || item.id !== list || (expectedName !== undefined && item.name !== expectedName)) throw 'changed'
    return item.name
  }
  async function fetchPage(cursor?: string, remote?: string, range?: Interval, expectedName?: string) {
    if (range && !validInterval(range)) throw 'unsafe'
    if (remote !== undefined && (!id.safeParse(remote).success || unsafe(remote))) throw 'unsafe'
    await personal(expectedName)
    const url = new URL(TODOIST_API + '/api/v1/tasks' + (range ? '/completed/by_completion_date' : ''))
    if (range) {
      url.searchParams.set('since', range.since)
      url.searchParams.set('until', range.until)
    }
    url.searchParams.set('project_id', list)
    url.searchParams.set('limit', '100')
    if (remote !== undefined) url.searchParams.set('ids', remote)
    if (cursor) url.searchParams.set('cursor', cursor)
    const data = await read(url)
    await personal(expectedName)
    if (range) {
      const { items, next_cursor } = z
        .object({ items: response.shape.results, next_cursor: response.shape.next_cursor })
        .parse(data)
      return { results: items, next_cursor }
    }
    return data
  }
  const load = pages(fetchPage, (row) => todoistObservation(row, list, settings))
  function deletion(remote: string, baseline: string, expectedName: string) {
    async function history(cursor?: string) {
      await personal(expectedName)
      const url = new URL(TODOIST_API + '/api/v1/activities')
      url.searchParams.set('object_type', 'item')
      url.searchParams.set('object_id', remote)
      url.searchParams.set('parent_project_id', list)
      url.searchParams.set('workspace_id', 'null')
      url.searchParams.set('limit', '200')
      if (cursor) url.searchParams.set('cursor', cursor)
      const data = await read(url)
      await personal(expectedName)
      return data
    }
    async function observe() {
      try {
        const marker = await latestDeletion(list, remote, baseline, history, unsafe)
        if (!marker) throw 'changed'
        const pending = response.parse(await fetchPage(undefined, remote, undefined, expectedName))
        if (pending.results.length || pending.next_cursor) throw 'changed'
        if (!active() || !(await verified()) || !active()) throw 'cancelled'
        return {
          remote,
          version: 'd' + marker.id + '_' + Date.parse(marker.at),
          deletedAt: marker.at,
          value: 'deleted' as const,
          scheduled: false,
        }
      } catch (error) {
        return fail(error)
      }
    }
    async function verify(before: { remote: string; version: string; value: unknown }) {
      const expected = before.version
      const at = 'deletedAt' in before ? before.deletedAt : undefined
      if (remote !== before.remote || before.value !== 'deleted') return { error: 'changed' as const }
      const next = await observe()
      if ('error' in next || (next.version === expected && next.deletedAt === at)) return next
      return { error: 'changed' as const }
    }
    return { service: 'todoist' as const, account, list, generation, baseline, remote, observe, verify }
  }
  async function confirm(remote: string, single = false): Promise<Item | Failure> {
    try {
      const { results, next_cursor } = response.parse(await fetchPage(undefined, remote))
      if (results.length !== 1 || next_cursor || results[0]?.id !== remote) throw 'changed'
      if (single && !independent(results[0])) throw 'changed'
      const item = await todoistObservation(results[0], list, settings)
      if (!item) throw 'changed'
      if (!active() || !(await verified()) || !active()) throw 'cancelled'
      return item
    } catch (error) {
      return fail(error)
    }
  }
  async function completionAt(remote: string, narrow: Interval, expectedName?: string) {
    const data = response.parse(await fetchPage(undefined, undefined, narrow, expectedName))
    const matches = data.results.filter((row) => row.id === remote)
    if (
      data.next_cursor ||
      matches.length !== 1 ||
      !data.results.every((row) => validCompletionRow(row, list, narrow)) ||
      new Set(data.results.map((row) => row.id)).size !== data.results.length
    )
      throw 'changed'
    const item = await todoistObservation(matches[0], list, settings, narrow)
    if (!item) throw 'changed'
    const pending = response.parse(await fetchPage(undefined, remote, undefined, expectedName))
    if (pending.next_cursor || pending.results.length) throw 'changed'
    if (!active() || !(await verified()) || !active()) throw 'cancelled'
    return { item, raw: matches[0] }
  }
  function relation(value: unknown) {
    return value === null ? false : id.safeParse(value).success ? true : null
  }
  async function linked(remote: string, version: string, done: boolean) {
    try {
      const title = await personal()
      const { results, next_cursor } = response.parse(await fetchPage(undefined, remote, undefined, title))
      if (next_cursor || results.length > 1) throw 'changed'
      let raw = results[0]
      let item: Item | undefined
      if (raw) {
        if (raw.id !== remote) throw 'changed'
        item = await todoistObservation(raw, list, settings)
      } else {
        const time = todoistTimes(version)?.completed
        if (!done || !time) throw 'changed'
        const narrow = { since: new Date(time - 1000).toISOString(), until: new Date(time + 1000).toISOString() }
        const found = await completionAt(remote, narrow, title)
        if (!found.item.completedAt || Date.parse(found.item.completedAt) !== time) throw 'changed'
        item = found.item
        raw = found.raw
      }
      if (!item || !active() || (await personal()) !== title || !active()) throw 'changed'
      return {
        title,
        item,
        hasParent: relation(raw?.parent_id),
        hasSection: relation(raw?.section_id),
      }
    } catch (error) {
      return fail(error)
    }
  }
  async function edit(
    title: string,
    before: Item,
    merging: boolean,
    reserve: () => ReturnType<typeof import('./task-links').reserveLinkedWrite>,
  ) {
    const saved = structuredClone(before)
    const { remote, version, value } = saved
    const fresh = await linked(remote, version, value.done)
    if (
      'error' in fresh ||
      (merging && fresh.hasParent !== false) ||
      fresh.title !== title ||
      !sameReview(saved, fresh.item) ||
      !(await verified()) ||
      !active()
    )
      throw 'changed'
    const reservation = await reserve()
    if (!active() || !(await verified()) || !active()) throw 'cancelled'
    const change = await reservation.take()
    if (
      change.kind !== 'update' ||
      change.remote !== remote ||
      change.version !== version ||
      change.patch.done !== undefined
    )
      throw 'changed'
    const { title: content, due } = change.patch
    if (content === undefined && due === undefined) throw 'changed'
    if (content !== undefined && (content.includes('@') || /^\*\s/u.test(content))) throw 'unsafe'
    const raw = await update(remote, JSON.stringify({ content, deadline_date: due }))
    const time = saved.completedAt ? Date.parse(saved.completedAt) : undefined
    const interval = time
      ? { since: new Date(time - 1000).toISOString(), until: new Date(time + 1000).toISOString() }
      : undefined
    const observed = await todoistObservation(raw, list, settings, interval)
    if (
      !observed ||
      observed.remote !== remote ||
      observed.completedAt !== saved.completedAt ||
      observed.scheduled !== saved.scheduled ||
      observed.value.title !== (content ?? value.title) ||
      observed.value.due !== (due === undefined ? value.due : due)
    )
      throw 'changed'
    return reservation.id
  }
  function completed(interval: Interval) {
    const range = Object.freeze({ ...interval })
    const load = pages(
      (cursor) => fetchPage(cursor, undefined, range),
      (row) => todoistObservation(row, list, settings, range),
    )
    async function verify(review: Review): Promise<Item | Failure> {
      try {
        const before = structuredClone(review)
        if (!before.completedAt || before.value === 'deleted' || !before.value.done || !validInterval(range))
          throw 'changed'
        const time = Date.parse(before.completedAt)
        if (!Number.isFinite(time) || time < Date.parse(range.since) || time >= Date.parse(range.until)) throw 'changed'
        const narrow = {
          since: new Date(Math.max(Date.parse(range.since), time - 1000)).toISOString(),
          until: new Date(Math.min(Date.parse(range.until), time + 1000)).toISOString(),
        }
        const { item } = await completionAt(before.remote, narrow)
        if (item.completedAt !== before.completedAt || !sameReview(before, item)) throw 'changed'
        return item
      } catch (error) {
        return fail(error)
      }
    }
    return { service: 'todoist' as const, account, list, generation, load, verify, range }
  }
  type Review = Pick<Item, 'remote' | 'version' | 'scheduled' | 'completedAt'> & {
    value: import('./task-sync').SharedTask | 'deleted'
  }
  function sameReview(before: Review, latest: Item) {
    return (
      before.value !== 'deleted' &&
      before.version === latest.version &&
      before.scheduled === latest.scheduled &&
      before.value.title === latest.value.title &&
      before.value.done === latest.value.done &&
      before.value.due === latest.value.due
    )
  }
  async function verify(
    review: Pick<Item, 'version' | 'remote' | 'scheduled'> & { value: import('./task-sync').SharedTask | 'deleted' },
    single = false,
  ): Promise<Item | Failure> {
    const before = structuredClone(review)
    const latest = await confirm(before.remote, single)
    if ('error' in latest) return latest
    if (!active()) return { error: 'cancelled' }
    if (!sameReview(before, latest)) return { error: 'changed' }
    return latest
  }
  function independent(input: unknown) {
    return z.object({ parent_id: z.null() }).safeParse(input).success
  }
  const candidates = pages(fetchPage, async (row) =>
    independent(row) ? todoistObservation(row, list, settings) : undefined,
  )
  async function create(title: string, take: () => Promise<import('./task-sync').SharedTask>) {
    if ((await personal()) !== title || !(await verified()) || !active()) throw 'changed'
    const { title: content, due, done } = await take()
    if (done || content.includes('@') || /^\*\s/u.test(content)) throw 'unsafe'
    const body = JSON.stringify({ project_id: list, content, ...(due && { deadline_date: due }) })
    const raw = await insert(body)
    const result = await todoistObservation(raw, list, settings)
    if (!result || result.value.title !== content || result.value.due !== due || result.scheduled || !independent(raw))
      throw 'changed'
    return result
  }
  return {
    service: 'todoist' as const,
    account,
    list,
    generation,
    load,
    confirm,
    verify,
    completed,
    personal,
    create,
    active,
    candidates,
    deletion,
    linked,
    edit,
  }
}
