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
    version: expect.stringMatching(/^[0-9a-f]{64}$/),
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
