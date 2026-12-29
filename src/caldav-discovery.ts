import { z } from 'zod'
import { createTodo, readTodo, updateTodo } from './caldav-content'
import { deletionEvent } from './caldav-evidence'
import { listProperties, memberName, strongTag, taskCollections, taskQuery, taskResources } from './caldav-lists'
import { caldavPassword, containsStoredKey, type Settings } from './config'
import { abortable } from './llm/client'
import { caldavOrigin } from './providers'
import { limitedBody } from './search'
import { SECRET_FORMATS } from './secret-formats'
import type { ChoiceReview } from './task-choice'
import type { SharedTask } from './task-sync'

type Source = {
  origin: string
  password: string
  signal: AbortSignal
  active: () => boolean
  authorized: (origin: string, password: string) => Promise<boolean>
  unsafe: (value: string) => boolean
}
type Request =
  | { method: 'PROPFIND' }
  | { method: 'REPORT' }
  | { method: 'RECEIPTS' }
  | { method: 'GET'; member: string; etag: string | null }
  | { method: 'DELETE'; member: string; etag: string; dispatch: () => void }
  | { method: 'PUT'; member: string; etag?: string; dispatch: () => void; take: () => Promise<string> }
async function request(
  { origin, password, signal, active, authorized, unsafe }: Source,
  selected: string | undefined,
  operation: Request,
) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)])
  const live = () => !deadline.aborted && active() && origin === caldavOrigin()
  const current = async () => live() && (await abortable(authorized(origin, password), deadline)) && live()
  try {
    if (!caldavPassword.safeParse(password).success || !live()) return { error: 'unsafe' as const }
    const encoded = btoa('g2:' + password)
    const hidden = (s: string) =>
      s.includes(password) || s.includes(encoded) || SECRET_FORMATS.some((re) => s.search(re) >= 0) || unsafe(s)
    if (selected !== undefined && (!/^[A-Za-z0-9_-]{1,128}$/.test(selected) || hidden(selected)))
      return { error: 'unsafe' as const }
    const home = new URL('/tasks/', origin)
    const collection = new URL(home.href + (selected === undefined ? '' : selected + '/'))
    const receipts = operation.method === 'RECEIPTS'
    if (receipts && !selected) throw Error()
    const get = operation.method === 'GET'
    const put = operation.method === 'PUT'
    const remove = operation.method === 'DELETE'
    if ((get || put || remove) && (!selected || !memberName.test(operation.member) || hidden(operation.member)))
      return { error: 'unsafe' as const }
    if ('etag' in operation && operation.etag != null && (!strongTag.test(operation.etag) || hidden(operation.etag)))
      return { error: 'unsafe' as const }
    const url = collection.href + (receipts ? '.deleted.json' : 'member' in operation ? operation.member : '')
    if (hidden(url) || !(await current()) || !live()) return { error: 'cancelled' as const }
    const payload = put
      ? await abortable(operation.take(), deadline)
      : operation.method === 'REPORT'
        ? taskQuery
        : listProperties
    if ((put && !(await current())) || !live()) return { error: 'cancelled' as const }
    if (put || remove) operation.dispatch()
    const response = await abortable(
      fetch(url, {
        method: receipts ? 'GET' : operation.method,
        ...(receipts || get || remove ? {} : { body: payload }),
        signal: deadline,
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        headers: {
          Authorization: 'Basic ' + encoded,
          ...(receipts
            ? { Accept: 'application/json' }
            : remove
              ? { 'If-Match': operation.etag }
              : put
                ? {
                    'Content-Type': 'text/calendar; charset=utf-8',
                    ...(operation.etag ? { 'If-Match': operation.etag } : { 'If-None-Match': '*' }),
                  }
                : get
                  ? operation.etag
                    ? { 'If-Match': operation.etag }
                    : {}
                  : {
                      Depth: selected === undefined || operation.method === 'REPORT' ? '1' : '0',
                      'Content-Type': 'application/xml; charset=utf-8',
                    }),
        },
      }),
      deadline,
    )
    const tag = response.headers.get('ETag')
    const validTag = tag !== null && strongTag.test(tag) && !hidden(tag)
    if (put || remove) {
      void response.body?.cancel().catch(() => {})
      if (
        (remove
          ? response.status !== 204
          : operation.etag
            ? ![200, 204].includes(response.status)
            : response.status !== 201) ||
        response.redirected ||
        (tag !== null && !validTag) ||
        !(await current()) ||
        !live()
      )
        return { error: 'failed' as const }
      return { xml: '', tag, home, collection, hidden, current, live }
    }
    if (
      !live() ||
      response.redirected ||
      (receipts
        ? response.status !== 200 ||
          !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(
            response.headers.get('Content-Type') ?? '',
          )
        : get
          ? response.status !== 200 ||
            !validTag ||
            (operation.etag !== null && tag !== operation.etag) ||
            !/^text\/calendar(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(
              response.headers.get('Content-Type') ?? '',
            )
          : response.status !== 207 ||
            !/^(application|text)\/xml(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(
              response.headers.get('Content-Type') ?? '',
            ))
    ) {
      void response.body?.cancel().catch(() => {})
      return { error: response.status === 401 || response.status === 403 ? ('access' as const) : ('failed' as const) }
    }
    const bytes = await abortable(
      limitedBody(response, deadline, receipts ? 32768 : get ? 65536 : undefined).arrayBuffer(),
      deadline,
    )
    if (!(await current()) || !live()) return { error: 'cancelled' as const }
    const xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return { xml, tag, home, collection, hidden, current, live }
  } catch {
    return { error: 'failed' as const }
  }
}

export async function discoverTasks(source: Source, selected?: string) {
  const result = await request(source, selected, { method: 'PROPFIND' })
  if (result.error) return { error: result.error }
  try {
    return { lists: taskCollections(result.xml, result.home, result.hidden, selected) }
  } catch {
    return { error: 'failed' as const }
  }
}

async function digest(text: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('')
}
type ReadSource = {
  settings: Settings
  review: ChoiceReview
  active: () => boolean
  signal: AbortSignal
  verify: (settings: Settings, review: ChoiceReview) => Promise<boolean>
}
type Observation = { remote: string; version: string; value: SharedTask }
type Preview = Observation & { verify: () => Promise<Observation | null> }

function accountSource({ settings, active, signal, verify }: ReadSource, selection: ChoiceReview) {
  const record = settings.caldav
  if (
    !record ||
    settings.privateMode ||
    selection.service !== 'caldav' ||
    !selection.list ||
    !selection.generation ||
    selection.account !== record.generation
  )
    throw Error()
  return {
    origin: record.origin,
    password: record.apiKey,
    active,
    signal,
    unsafe: (value) => containsStoredKey(value, settings),
    authorized: async (origin, password) =>
      !settings.privateMode &&
      settings.caldav === record &&
      record.origin === origin &&
      record.apiKey === password &&
      record.generation === selection.account &&
      (await verify(settings, selection)),
  } satisfies Source
}
export async function caldavTasks({ settings, review, active, signal, verify }: ReadSource) {
  try {
    const record = settings.caldav
    const selection = structuredClone(review)
    const { list } = selection
    if (
      settings.privateMode ||
      !record ||
      selection.service !== 'caldav' ||
      !list ||
      !selection.generation ||
      selection.account !== record.generation
    )
      return { error: 'unsafe' as const }
    const source = accountSource({ settings, review, active, signal, verify }, selection)
    const eligible = await discoverTasks(source, list)
    if (eligible.error) return { error: eligible.error }
    const result = await request(source, list, { method: 'REPORT' })
    if (result.error) return { error: result.error }
    const rows = taskResources(result.xml, result.collection, result.hidden)
    const ids = new Set<string>()
    const items: Preview[] = []
    for (const { raw, etag, member } of rows) {
      const item = readTodo(raw, settings)
      if (!item) continue
      if (ids.has(item.uid)) throw Error()
      ids.add(item.uid)
      const remote = await digest(JSON.stringify([list, member, item.uid]))
      const version = await digest(etag)
      const expected = JSON.stringify(item)
      async function confirm() {
        try {
          const fresh = await discoverTasks(source, list)
          if ('error' in fresh) return null
          const response = await request(source, list, { method: 'GET', member, etag })
          if ('error' in response) return null
          const observed = readTodo(response.xml, settings)
          if (!observed || JSON.stringify(observed) !== expected || !response.live()) return null
          return { remote, version, value: observed.value }
        } catch {
          return null
        }
      }
      items.push({ remote, version, value: Object.freeze(item.value), verify: confirm })
    }
    if (!(await result.current()) || !result.live()) return { error: 'cancelled' as const }
    return { items, skipped: rows.length - items.length }
  } catch {
    return { error: 'failed' as const }
  }
}

export async function reservedTodo(
  context: ReadSource,
  name: string,
  attempt: string,
  take?: () => Promise<SharedTask>,
  dispatch = () => {},
) {
  const review = structuredClone(context.review)
  if (!z.uuidv4().safeParse(attempt).success || review.pending !== attempt || !review.list) throw Error()
  const source = accountSource(context, review)
  const list = review.list
  async function check() {
    const result = await discoverTasks(source, list)
    if (result.lists?.[0]?.name !== name) throw Error()
  }
  const uid = await digest('caldav-vtodo:' + attempt)
  const member = uid + '.ics'
  async function read(etag: string | null) {
    await check()
    const response = await request(source, list, { method: 'GET', member, etag })
    if (response.error || !response.tag) throw Error()
    const item = readTodo(response.xml, context.settings)
    if (!item || item.uid !== uid) throw Error()
    const remote = await digest(JSON.stringify([list, member, item.uid]))
    const version = await digest(response.tag)
    if (!(await response.current()) || !response.live()) throw Error()
    return { remote, version, value: item.value, etag: response.tag }
  }
  let expected: string | null = null
  if (take) {
    await check()
    const put = await request(source, list, {
      method: 'PUT',
      dispatch,
      member,
      take: async () => {
        const raw = createTodo(await take(), context.settings, new Date(), uid)
        if (!raw) throw Error()
        return raw
      },
    })
    if (put.error) throw Error()
    expected = put.tag
  }
  const { etag, ...observed } = await read(expected)
  return {
    ...observed,
    verify: async () => {
      const { etag: _, ...next } = await read(etag)
      if (JSON.stringify(next) !== JSON.stringify(observed)) throw Error()
      return next
    },
  }
}

export async function selectedCaldavName(context: ReadSource) {
  const review = structuredClone(context.review)
  const source = accountSource(context, review)
  const result = await discoverTasks(source, review.list)
  const name = result.lists?.[0]?.name
  if (!name || !context.active()) throw Error()
  return name
}

type Dispatch = Awaited<ReturnType<typeof import('./task-links').reserveLinkedWrite>>['take']

export async function changeLinkedTodo(
  context: ReadSource,
  name: string,
  observed: Observation,
  take: Dispatch,
  dispatch: () => void,
) {
  const review = structuredClone(context.review)
  const source = accountSource(context, review)
  const list = review.list
  if (!list) throw Error()
  const check = async () => {
    const result = await discoverTasks(source, list)
    if (result.lists?.[0]?.name !== name) throw Error()
  }
  await check()
  const page = await request(source, list, { method: 'REPORT' })
  if (page.error) throw Error()
  const rows = taskResources(page.xml, page.collection, page.hidden)
  const uids = new Set<string>()
  let found: { member: string; etag: string; uid: string } | undefined
  for (const { member, etag, raw } of rows) {
    const parsed = readTodo(raw, context.settings)
    if (!parsed) continue
    if (uids.has(parsed.uid)) throw Error()
    uids.add(parsed.uid)
    if ((await digest(JSON.stringify([list, member, parsed.uid]))) === observed.remote)
      found = { member, etag, uid: parsed.uid }
  }
  if (!found || (await digest(found.etag)) !== observed.version) throw Error()
  const { member, etag, uid } = found
  await check()
  const before = await request(source, list, { method: 'GET', member, etag })
  if (before.error) throw Error()
  const parsed = readTodo(before.xml, context.settings)
  if (!parsed || parsed.uid !== uid || JSON.stringify(parsed.value) !== JSON.stringify(observed.value)) throw Error()
  await check()
  const plan = await take()
  if (plan.remote !== observed.remote || plan.version !== observed.version) throw Error()
  if (plan.kind === 'delete') {
    const response = await request(source, list, { method: 'DELETE', member, etag, dispatch })
    if (response.error) throw Error()
    return { remote: observed.remote, deleted: true as const }
  }
  const value = { ...parsed.value, ...plan.patch }
  const encoded = updateTodo(before.xml, value, context.settings, new Date())
  if (!encoded) throw Error()
  const put = await request(source, list, { method: 'PUT', member, etag, dispatch, take: async () => encoded })
  if (put.error) throw Error()
  await check()
  const after = await request(source, list, { method: 'GET', member, etag: put.tag })
  if (after.error || !after.tag || after.tag === etag) throw Error()
  const verified = readTodo(after.xml, context.settings)
  if (!verified || verified.uid !== uid || JSON.stringify(verified.value) !== JSON.stringify(value)) throw Error()
  return { remote: observed.remote, version: await digest(after.tag), value }
}

export async function deletedTodo(context: ReadSource, remote: string, version: string) {
  const review = structuredClone(context.review)
  const source = accountSource(context, review)
  const list = review.list
  if (!list) throw Error()
  const verify = async () => {
    const batch = await caldavTasks({ ...context, review })
    if (!batch.items || batch.skipped !== 0 || batch.items.some((row) => row.remote === remote)) throw Error()
    const name = await selectedCaldavName({ ...context, review })
    const started = Date.now()
    const result = await request(source, list, { method: 'RECEIPTS' })
    if (result.error) throw Error()
    const event = deletionEvent(JSON.parse(result.xml), list, remote, version)
    const live = () => {
      const elapsed = Date.now() - started
      return elapsed >= 0 && elapsed < 15000 && result.live()
    }
    if (!event || !live()) throw Error()
    return { name, event, live }
  }
  const initial = await verify()
  return {
    name: initial.name,
    confirm: async () => {
      const next = await verify()
      if (next.event !== initial.event || next.name !== initial.name) throw Error()
      return next.live
    },
  }
}
