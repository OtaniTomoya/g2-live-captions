import { expect, it } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { todoistObservation } from '../src/todoist-observation'

const token = 'z'.repeat(40)
const settings = SettingsSchema.parse({
  ...DEFAULT_SETTINGS,
  todoist: { generation: crypto.randomUUID(), apiKey: token },
})
const sample = {
  id: 'one',
  project_id: 'personal',
  checked: false,
  is_deleted: false,
  completed_at: null,
  responsible_uid: null,
  content: '**確認**',
  description: '非公開の説明',
  deadline: { date: '2028-02-29', lang: 'ja' },
  due: { date: '2028-02-15T20:30:00', is_recurring: false },
  updated_at: '2026-12-29T09:10:11.123456Z',
}
const observe = (patch: Record<string, unknown> = {}) =>
  todoistObservation({ ...sample, ...patch }, 'personal', settings)
it('distinguishes civil deadlines from schedules without exposing descriptions', async () => {
  const first = await observe()
  expect(first).toEqual({
    remote: 'one',
    version: expect.stringMatching(/^t[0-9]+_[0-9a-f]{64}$/),
    value: { title: '**確認**', due: '2028-02-29', done: false },
    scheduled: true,
  })
  expect((await observe({ description: '変更' }))?.version).not.toBe(first?.version)
  expect(await observe({ deadline: null, due: null })).toMatchObject({ scheduled: false, value: { due: null } })
})
it.each([
  { id: token },
  { content: token },
  { content: token.split('').join(' ') },
  { content: '\u2800' },
  { content: '確認\u202e' },
  { content: ' 改変 ' },
  { project_id: 'other' },
  { checked: true },
  { is_deleted: true },
  { completed_at: sample.updated_at },
  { responsible_uid: 'other' },
  { due: { is_recurring: true } },
  { due: {} },
  { deadline: undefined },
  { deadline: { date: '2027-02-29' } },
  { deadline: { date: '2028-02-29T00:00:00Z' } },
  { updated_at: undefined },
])('rejects unsupported observation %#', async (patch) => {
  expect(await observe(patch)).toBeUndefined()
})

import { afterEach, vi } from 'vitest'
import { todoistItems } from '../src/todoist-projects'

const personal = {
  id: 'personal',
  name: '個人',
  is_shared: false,
  is_archived: false,
  is_deleted: false,
  is_frozen: false,
  inbox_project: true,
  role: 'READ_WRITE',
  access: null,
}
const projectUrl = 'https://api.todoist.com/api/v1/projects/personal'
const tasksUrl = 'https://api.todoist.com/api/v1/tasks?project_id=personal&limit=100'
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
function setup() {
  const send = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', send)
  const account = settings.todoist!.generation
  const controller = new AbortController()
  const source = {
    settings,
    account,
    token,
    signal: controller.signal,
    current: () => true,
    verifyTodoist: vi.fn(async () => true),
  }
  const selection = {
    service: 'todoist' as const,
    account,
    list: 'personal',
    generation: crypto.randomUUID(),
    importStamp: crypto.randomUUID(),
  }
  const current = vi.fn(async () => ({ ...selection }))
  const reader = todoistItems(source, selection, current)
  function page(data: unknown, after: unknown = personal) {
    send
      .mockResolvedValueOnce(Response.json(personal))
      .mockResolvedValueOnce(Response.json(data))
      .mockResolvedValueOnce(Response.json(after))
  }
  return { send, ...reader, page, current, selection, source, controller }
}
it('scopes each read to the same personal project and rechecks after receiving tasks', async () => {
  const { send, load, page, confirm } = setup()
  page({ results: [sample, { ...sample, id: 'two', project_id: 'other' }], next_cursor: 'more' })
  page({ results: [{ ...sample, id: 'three' }] })
  page({ results: [sample] })
  const first = await load()
  if ('error' in first || !first.next) throw Error()
  expect(first.unsupported).toBe(1)
  expect(first.items).toEqual([await observe()])
  expect(await first.next()).toMatchObject({ items: [{ remote: 'three' }] })
  expect(await confirm('one')).toEqual(first.items[0])
  expect(send.mock.calls.map(([url]) => url)).toEqual(
    [tasksUrl, tasksUrl + '&cursor=more', tasksUrl + '&ids=one'].flatMap((url) => [projectUrl, url, projectUrl]),
  )
  for (const [, init] of send.mock.calls)
    expect(init).toMatchObject({
      method: 'GET',
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
    })
})
it.each([
  { results: [] },
  { results: [sample], next_cursor: 'more' },
  { results: [sample, sample] },
  { results: [{ ...sample, id: 'other' }] },
  { results: [{ ...sample, checked: true }] },
  { results: [{ ...sample, is_deleted: true }] },
  { results: [{ ...sample, project_id: 'elsewhere' }] },
])('rejects ambiguous or missing confirmation %#', async (data) => {
  const { page, confirm } = setup()
  page(data)
  expect(await confirm('one')).toEqual({ error: 'changed' })
})
it.each(['before', 'after'])('rejects sharing %s the task read', async (timing) => {
  const { page, send, load } = setup()
  const shared = { ...personal, is_shared: true }
  if (timing === 'before') send.mockResolvedValueOnce(Response.json(shared))
  else page({ results: [sample] }, shared)
  expect(await load()).toEqual({ error: 'changed' })
  expect(send).toHaveBeenCalledTimes(timing === 'before' ? 1 : 3)
})
it.each(['selection', 'revoke', 'abort', 'duplicate', 'cursor'])('guards continuation on %s', async (reason) => {
  const { page, send, load, current, selection, source, controller } = setup()
  page({ results: [sample], next_cursor: 'more' })
  const first = await load()
  if ('error' in first || !first.next) throw Error()
  if (reason === 'selection') current.mockResolvedValue({ ...selection, generation: crypto.randomUUID() })
  if (reason === 'revoke') source.verifyTodoist.mockResolvedValue(false)
  if (reason === 'abort') controller.abort()
  if (reason === 'duplicate') page({ results: [sample] })
  if (reason === 'cursor') page({ results: [], next_cursor: 'more' })
  expect(await first.next()).toHaveProperty('error')
  expect(send).toHaveBeenCalledTimes(['duplicate', 'cursor'].includes(reason) ? 6 : 3)
})
it('fails closed on selection loss during fingerprinting', async () => {
  const { page, load, current, selection } = setup()
  page({ results: [sample] })
  const digest = crypto.subtle.digest.bind(crypto.subtle)
  vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce((algorithm, bytes) => {
    current.mockResolvedValue({ ...selection, generation: crypto.randomUUID() })
    return digest(algorithm, bytes)
  })
  expect(await load()).toEqual({ error: 'cancelled' })
})

it.each([{ description: '別の説明' }, { content: '別の内容' }, { updated_at: '2026-12-29T09:11:00Z' }])(
  'rejects changes to the approved item %#',
  async (change) => {
    const { page, verify } = setup()
    const reviewed = (await observe())!
    page({ results: [{ ...sample, ...change }] })
    expect(await verify(reviewed)).toEqual({ error: 'changed' })
  },
)
it('rechecks a snapshot unaffected by later mutation of the preview', async () => {
  const { page, verify } = setup()
  const reviewed = (await observe())!
  page({ results: [sample] })
  const result = verify(reviewed)
  reviewed.value.title = '書き換え'
  expect(await result).toEqual(await observe())
})
it('rejects a forged value even if the observation fingerprint matches', async () => {
  const { page, verify } = setup()
  const reviewed = (await observe())!
  page({ results: [sample] })
  reviewed.value.due = null
  expect(await verify(reviewed)).toEqual({ error: 'changed' })
})
it.each(['', '../tasks', 'abc,def', token])('does not use unsafe task id %#', async (id) => {
  const { send, confirm } = setup()
  expect(await confirm(id)).toEqual({ error: 'unsafe' })
  expect(send).not.toHaveBeenCalled()
})

it.each([
  [403, 'access'],
  [404, 'changed'],
  [429, 'rate'],
  [503, 'unavailable'],
] as const)('does not infer deletion or retry after HTTP %i', async (status, error) => {
  const { send, verify } = setup()
  send.mockResolvedValueOnce(Response.json(personal)).mockResolvedValueOnce(new Response('非公開の応答', { status }))
  expect(await verify((await observe())!)).toEqual({ error })
  expect(send).toHaveBeenCalledTimes(2)
})

const interval = { since: '2026-12-01T12:00:00.000Z', until: '2026-12-29T12:00:00.000Z' }
const finished = { ...sample, checked: true, completed_at: '2026-12-29T09:10:10.125456Z' }
it.each([
  [interval.since, true],
  [interval.until, false],
  ['2026-12-29T11:59:59.999999Z', true],
  ['2026-12-01T11:59:59.999999Z', false],
  ['2026-12-29T13:00:00+01:00', false],
  ['2026-12-29', false],
  [null, false],
] as const)('checks the half-open completion interval at %s', async (completed_at, eligible) => {
  const item = await todoistObservation({ ...finished, completed_at }, 'personal', settings, interval)
  expect(item?.value.done === true).toBe(eligible)
})
it.each([
  { checked: false },
  { is_deleted: true },
  { due: { is_recurring: true } },
  { responsible_uid: 'someone' },
  { project_id: 'other' },
])('rejects inconsistent or unsupported completions %#', async (patch) => {
  expect(await todoistObservation({ ...finished, ...patch }, 'personal', settings, interval)).toBeUndefined()
})
it.each(['reopened', 'missing', 'changed', 'ambiguous', 'incomplete', 'unchanged'])(
  'verifies the completion against both feeds on %s',
  async (reason) => {
    const { page, send, completed } = setup()
    const reader = completed(interval)
    page({ items: [finished] })
    const result = await reader.load()
    if ('error' in result) throw Error()
    expect(result.items[0]?.value.done).toBe(true)
    const path = new URL(String(send.mock.calls[1]?.[0]))
    expect(path.pathname).toBe('/api/v1/tasks/completed/by_completion_date')
    expect(path.searchParams.get('project_id')).toBe('personal')
    expect(path.searchParams.get('since')).toBe(interval.since)
    expect(path.searchParams.get('until')).toBe(interval.until)
    const rows =
      reason === 'missing'
        ? []
        : reason === 'changed'
          ? [{ ...finished, description: '変更' }]
          : reason === 'ambiguous'
            ? [finished, finished]
            : [finished]
    page({ items: rows, ...(reason === 'incomplete' ? { next_cursor: 'more' } : {}) })
    page({ results: reason === 'reopened' ? [sample] : [] })
    const verified = await reader.verify(result.items[0]!)
    if (reason === 'unchanged') {
      expect(verified).toEqual(result.items[0])
      expect(send.mock.calls[7]?.[0]).toBe(tasksUrl + '&ids=one')
    } else expect(verified).toHaveProperty('error')
  },
)

it.each([
  { ...interval, since: interval.until },
  { ...interval, until: '2026-12-29T12:00:00.001Z' },
  { ...interval, until: 'invalid' },
  { ...interval, since: '2026-12-01T12:00:00Z' },
])('rejects unbounded or noncanonical ranges before a request %#', async (range) => {
  const { send, completed } = setup()
  expect(await completed(range).load()).toEqual({ error: 'unsafe' })
  expect(send).not.toHaveBeenCalled()
})
it('pins the original request interval across pages and rejects duplicate results', async () => {
  const { send, completed, page } = setup()
  const chosen = { ...interval }
  const read = completed(chosen)
  page({ items: [finished], next_cursor: 'another' })
  page({ items: [finished] })
  const result = await read.load()
  if ('error' in result || !result.next) throw Error()
  chosen.since = interval.until
  expect(await result.next()).toEqual({ error: 'changed' })
  const path = new URL(String(send.mock.calls[4]?.[0]))
  expect(path.searchParams.get('cursor')).toBe('another')
  expect(path.searchParams.get('since')).toBe(interval.since)
  expect(path.searchParams.get('until')).toBe(interval.until)
})
it.each([interval.since, '2026-12-29T11:59:59.999999Z'])(
  'clamps verification to the original period at %s',
  async (completed_at) => {
    const { send, completed, page } = setup()
    const reader = completed(interval)
    const item = { ...finished, completed_at }
    page({ items: [item] })
    const result = await reader.load()
    if ('error' in result) throw Error()
    page({ items: [item] })
    page({ results: [] })
    expect(await reader.verify(result.items[0]!)).toEqual(result.items[0])
    const narrowed = new URL(String(send.mock.calls[4]?.[0])).searchParams
    const start = Date.parse(narrowed.get('since')!)
    const end = Date.parse(narrowed.get('until')!)
    expect(start).toBeGreaterThanOrEqual(Date.parse(interval.since))
    expect(start).toBeLessThanOrEqual(Date.parse(completed_at))
    expect(end).toBeGreaterThan(Date.parse(completed_at))
    expect(end).toBeLessThanOrEqual(Date.parse(interval.until))
    expect(end - start).toBeLessThanOrEqual(2000)
  },
)

it('rejects duplicate IDs in the confirmation window, including other tasks', async () => {
  const { completed, page } = setup()
  const reader = completed(interval)
  page({ items: [finished] })
  const result = await reader.load()
  if ('error' in result) throw Error()
  const other = { ...finished, id: 'other' }
  page({ items: [finished, other, other] })
  page({ results: [] })
  expect(await reader.verify(result.items[0]!)).toEqual({ error: 'changed' })
})

it.each([
  [{ id: 'other' }, false],
  [{ ...finished, id: 'other', project_id: 'elsewhere' }, false],
  [{ ...finished, id: 'other', completed_at: interval.until }, false],
  [{ ...finished, id: 'other', due: { is_recurring: true } }, true],
  [{ ...finished, id: 'other', responsible_uid: 'someone' }, true],
] as const)('checks unrelated completion rows for structural validity %#', async (other, valid) => {
  const { completed, page } = setup()
  const reader = completed(interval)
  page({ items: [finished] })
  const result = await reader.load()
  if ('error' in result) throw Error()
  page({ items: [finished, other] })
  page({ results: [] })
  expect(await reader.verify(result.items[0]!)).toEqual(valid ? result.items[0] : { error: 'changed' })
})

const deleted = {
  id: 11,
  object_type: 'item',
  object_id: 'one',
  parent_project_id: 'personal',
  event_type: 'deleted',
  event_date: '2024-02-01T00:00:00Z',
}
it.each(['same', 'different', 'reappeared', 'shared', 'unavailable', 'incomplete', 'newer'])(
  'rechecks scoped activity and absence on %s',
  async (reason) => {
    const { send, page, deletion } = setup()
    const initial = await observe({ updated_at: '2024-01-01T00:00:00Z' })
    const reader = deletion('one', initial!.version, personal.name)
    const earlier = { ...deleted, id: 10, event_type: 'added', event_date: '2024-01-01T00:00:00Z' }
    page({ results: [deleted], next_cursor: 'more' })
    page({ results: [earlier], next_cursor: null })
    page({ results: [], next_cursor: null })
    const marker = await reader.observe()
    if ('error' in marker) throw Error()
    expect(marker.value).toBe('deleted')
    const url = new URL(String(send.mock.calls[1]![0]))
    expect(url.origin + url.pathname).toBe('https://api.todoist.com/api/v1/activities')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      object_id: 'one',
      object_type: 'item',
      parent_project_id: 'personal',
      workspace_id: 'null',
      limit: '200',
    })
    expect(new URL(String(send.mock.calls[4]![0])).searchParams.get('cursor')).toBe('more')
    expect(send.mock.calls[7]![0]).toBe(tasksUrl + '&ids=one')
    if (reason === 'unavailable')
      send.mockResolvedValueOnce(Response.json(personal)).mockResolvedValueOnce(new Response(null, { status: 403 }))
    else {
      page(
        {
          results: [
            { ...deleted, id: reason === 'different' ? 12 : 11 },
            reason === 'newer' ? { ...earlier, event_date: '2024-02-02T00:00:00Z' } : earlier,
          ],
          next_cursor: null,
        },
        { ...personal, is_shared: reason === 'shared' },
      )
      page({ results: reason === 'reappeared' ? [sample] : [], next_cursor: reason === 'incomplete' ? 'x' : null })
    }
    const checked = await reader.verify(marker)
    if (reason === 'same') expect(checked).toEqual(marker)
    else expect(checked).toHaveProperty('error')
    expect(send.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true)
  },
)

it('rejects a different event time even within the same millisecond after approval', async () => {
  const { page, deletion } = setup()
  const initial = await observe({ updated_at: '2024-01-01T00:00:00Z' })
  const reader = deletion('one', initial!.version, personal.name)
  for (const fraction of ['000001', '000002']) {
    page({ results: [{ ...deleted, event_date: '2024-02-01T00:00:00.' + fraction + 'Z' }], next_cursor: null })
    page({ results: [], next_cursor: null })
  }
  const marker = await reader.observe()
  if ('error' in marker) throw Error()
  expect(await reader.verify(marker)).toEqual({ error: 'changed' })
})

it.each(['same', 'earlier', 'later'])(
  'binds deletion to the newer of update and completion time on %s',
  async (relation) => {
    const { page, deletion, send } = setup()
    const completed_at = '2024-02-01T00:00:00.123300Z'
    const completed = await todoistObservation(
      { ...sample, updated_at: '2024-01-01T00:00:00Z', checked: true, completed_at },
      'personal',
      settings,
      { since: '2024-02-01T00:00:00.000Z', until: '2024-02-02T00:00:00.000Z' },
    )
    if (!completed) throw Error()
    const reader = deletion('one', completed.version, personal.name)
    const fraction = relation === 'same' ? '123900' : relation === 'earlier' ? '122999' : '124000'
    page({ results: [{ ...deleted, event_date: '2024-02-01T00:00:00.' + fraction + 'Z' }], next_cursor: null })
    page({ results: [], next_cursor: null })
    const proof = await reader.observe()
    if (relation === 'later') expect(proof).toHaveProperty('value', 'deleted')
    else {
      expect(proof).toEqual({ error: 'changed' })
      expect(send).toHaveBeenCalledTimes(3)
    }
  },
)

import { todoistTimes } from '../src/todoist-history'

it('retains the exact lookup millisecond when a completed task was later edited', async () => {
  const completed_at = '2024-02-01T00:00:00.123999Z'
  const updated_at = '2024-04-01T12:30:00.456Z'
  const item = await todoistObservation({ ...sample, checked: true, completed_at, updated_at }, 'personal', settings, {
    since: '2024-02-01T00:00:00.000Z',
    until: '2024-02-02T00:00:00.000Z',
  })
  expect(todoistTimes(item!.version)).toEqual({ observed: Date.parse(updated_at), completed: Date.parse(completed_at) })
  expect(todoistTimes('t1_2_' + 'f'.repeat(64))).toBeUndefined()
  expect(todoistTimes((await observe())!.version)).toEqual({ observed: Date.parse(sample.updated_at), completed: null })
})

it.each([
  'same',
  'active',
  'different',
  'duplicate',
  'error',
  'renamed',
  'reopened',
  'old',
  'wrong',
  'child',
  'unknown',
  'sectionOnly',
  'parentOnly',
  'incomplete',
])('reads only the linked project and reviewed completion instant on %s', async (reason) => {
  const { page, send, linked } = setup()
  const completed_at = '2024-02-01T00:00:00.123987Z'
  const first = {
    ...sample,
    checked: true,
    completed_at,
    updated_at: '2024-03-01T00:00:00Z',
    parent_id: null,
    section_id: null,
  }
  const previous = await todoistObservation(first, 'personal', settings, {
    since: '2024-02-01T00:00:00.000Z',
    until: '2024-02-02T00:00:00.000Z',
  })
  if (!previous) throw Error()
  send.mockResolvedValueOnce(Response.json(personal))
  if (reason === 'error')
    send.mockResolvedValueOnce(Response.json(personal)).mockResolvedValueOnce(new Response(null, { status: 404 }))
  else
    page({
      results: reason === 'active' ? [{ ...sample, parent_id: null, section_id: 'group' }] : [],
      next_cursor: reason === 'incomplete' ? 'more' : null,
    })
  if (reason !== 'active') {
    const current = {
      ...first,
      content: '変更',
      ...(reason === 'different' && { completed_at: '2024-02-01T00:00:00.124000Z' }),
      ...(reason === 'child' && { parent_id: 'parent' }),
      ...(reason === 'wrong' && { project_id: 'wrong' }),
      ...(reason === 'unknown' && { section_id: undefined }),
      ...(reason === 'sectionOnly' && { parent_id: undefined, section_id: 'group' }),
      ...(reason === 'parentOnly' && { parent_id: 'parent', section_id: undefined }),
    }
    page({ items: reason === 'duplicate' ? [current, current] : [current] })
    page({ results: reason === 'reopened' ? [sample] : [] })
  }
  send.mockResolvedValueOnce(Response.json({ ...personal, name: reason === 'renamed' ? '改名' : personal.name }))
  const result = await linked('one', reason === 'old' ? 'a'.repeat(64) : previous.version, true)
  if (reason === 'active')
    expect(result).toMatchObject({ item: { value: { done: false } }, hasSection: true, hasParent: false })
  else if (['same', 'unknown', 'child', 'sectionOnly', 'parentOnly'].includes(reason)) {
    expect(result).toMatchObject({
      item: { value: { done: true, title: '変更' } },
      hasParent: reason === 'sectionOnly' ? null : reason === 'child' || reason === 'parentOnly',
      hasSection: reason === 'unknown' || reason === 'parentOnly' ? null : reason === 'sectionOnly',
    })
    const request = new URL(String(send.mock.calls[5]![0]))
    expect(request.searchParams.get('since')).toBe('2024-01-31T23:59:59.123Z')
    expect(request.searchParams.get('project_id')).toBe('personal')
  } else expect(result).toHaveProperty('error')
  if (['old', 'incomplete', 'error', 'active'].includes(reason))
    expect(send.mock.calls.some(([url]) => String(url).includes('/completed/'))).toBe(false)
  expect(send.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true)
})

import { compareTodoist } from '../src/todoist-comparison'

it.each(['same', 'incoming', 'outgoing', 'merge', 'conflict', 'pending', 'stale', 'dismissed'])(
  'compares a bound Todoist item without any writes on %s',
  async (reason) => {
    const reader = setup()
    const { page, selection, send } = reader
    const baseline = { title: sample.content, due: sample.deadline.date, done: false }
    const row = {
      id: 'local',
      revision: 1,
      status: 'open' as const,
      title: sample.content,
      category: '仕事' as const,
      urgent: false,
      due: baseline.due,
      createdAt: 1,
    }
    const link = {
      local: row.id,
      revision: 1,
      baseline,
      remote: 'one',
      generation: selection.generation,
      stamp: crypto.randomUUID(),
      version: 'a'.repeat(64),
    }
    if (reason === 'stale') link.generation = crypto.randomUUID()
    if (reason === 'pending') Object.assign(link, { write: { id: crypto.randomUUID(), revision: 1, result: baseline } })
    if (reason === 'dismissed') Object.assign(row, { status: 'dismissed' })
    if (['outgoing', 'merge', 'conflict'].includes(reason)) {
      row.title = '端末'
      row.revision++
    }
    reader.send.mockResolvedValueOnce(Response.json(personal))
    page({
      results: [
        {
          ...sample,
          ...(reason === 'merge' && { deadline: null }),
          ...(['incoming', 'conflict'].includes(reason) && { content: 'リモート' }),
        },
      ],
    })
    send.mockResolvedValueOnce(Response.json(personal))
    const result = await compareTodoist(reader, link, row, settings)
    if (reason === 'same') expect(result?.plan.kind).toBe('same')
    else if (reason === 'incoming') expect(result?.plan.kind).toBe('updateLocal')
    else if (reason === 'outgoing') expect(result?.plan.kind).toBe('updateRemote')
    else if (reason === 'merge')
      expect(result?.plan).toEqual({ kind: 'updateBoth', value: { title: '端末', due: null, done: false } })
    else if (reason === 'conflict') expect(result?.plan).toEqual({ kind: 'conflict', fields: ['title'] })
    else {
      expect(result).toBeUndefined()
      expect(send).not.toHaveBeenCalled()
    }
    expect(send.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true)
  },
)
