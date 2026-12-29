import { afterEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, newResetId, SettingsSchema } from '../src/config'
import { googleTaskItems } from '../src/google-task-items'

const entry = { kind: 'tasks#task', id: 'one', etag: '"rev"', title: '買い物', status: 'needsAction' }
const data = { kind: 'tasks#tasks', items: [entry], nextPageToken: 'a+/=' }
const send = vi.fn<typeof fetch>()
function setup(list = 'work') {
  vi.stubGlobal('fetch', send.mockReset())
  const current = vi.fn(() => true)
  const account = newResetId()
  const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
  const signal = new AbortController().signal
  return { ...googleTaskItems({ account, settings, token: 'fake-access', signal, current }, list), current }
}
afterEach(() => vi.unstubAllGlobals())
it('requests only the selected list and fetches the next page on demand', async () => {
  const { load, read } = setup()
  send
    .mockResolvedValueOnce(Response.json(data))
    .mockResolvedValueOnce(
      Response.json({
        kind: data.kind,
        items: [
          { ...entry, id: 'two', deleted: true },
          { ...entry, id: 'three', assignmentInfo: {} },
        ],
      }),
    )
    .mockResolvedValueOnce(Response.json(entry))
  const page = await load()
  if ('error' in page) throw Error(page.error)
  expect(send).toHaveBeenCalledOnce()
  const url = new URL(String(send.mock.calls[0]![0]))
  expect(url.origin + url.pathname).toBe('https://tasks.googleapis.com/tasks/v1/lists/work/tasks')
  expect(Object.fromEntries(url.searchParams)).toMatchObject({
    showCompleted: 'true',
    showHidden: 'true',
    showDeleted: 'true',
    showAssigned: 'false',
    maxResults: '100',
  })
  expect(url.searchParams.get('fields')).not.toMatch(/notes|links/)
  expect(await page.next!()).toMatchObject({ items: [{ remote: 'two', value: 'deleted' }], unsupported: 1 })
  expect(new URL(String(send.mock.calls[1]![0])).searchParams.get('pageToken')).toBe(data.nextPageToken)
  expect(await read('one')).toEqual(page.items[0])
  expect(String(send.mock.calls[2]![0])).toContain('/tasks/one?')
})
it.each(['@default', '../private', 'a/b', 'fake-access', ''])('rejects an unsafe list or task id %s', async (id) => {
  expect(await setup(id).load()).toEqual({ error: 'unsafe' })
  expect(await setup().read(id)).toEqual({ error: 'unsafe' })
  expect(send).not.toHaveBeenCalled()
})
it('does not infer a deletion from a missing or mismatched item', async () => {
  const { read } = setup()
  send
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ ...entry, id: 'other', deleted: true }))
  expect(await read('one')).toEqual({ error: 'changed' })
  expect(await read('one')).toEqual({ error: 'changed' })
})
it('rejects an obsolete selection before returning the result', async () => {
  const { load, current } = setup()
  send.mockImplementationOnce(async () => {
    current.mockReturnValue(false)
    return Response.json(data)
  })
  expect(await load()).toEqual({ error: 'cancelled' })
})
it.each(['id', 'cursor'])('rejects repeated %s', async (reason) => {
  const { load } = setup()
  send
    .mockResolvedValueOnce(Response.json(data))
    .mockResolvedValueOnce(Response.json({ ...data, items: reason === 'id' ? [entry] : [] }))
  const result = await load()
  if ('error' in result) throw Error(result.error)
  expect(await result.next!()).toEqual({ error: reason === 'id' ? 'changed' : 'unsafe' })
})
it.each([
  { etag: '"rev2"' },
  { title: '変更後' },
  { status: 'completed' },
  { deleted: true },
  { due: '2026-12-25T00:00:00Z' },
  { deadline: { date: { year: 2026, month: 12, day: 31 } } },
])('requires a new review when a confirmed row changes %j', async (patch) => {
  const { load, verify } = setup()
  send.mockResolvedValueOnce(Response.json(data)).mockResolvedValueOnce(Response.json({ ...entry, ...patch }))
  const first = await load()
  if ('error' in first) throw Error(first.error)
  expect(await verify(first.items[0]!)).toEqual({ error: 'changed' })
  expect(send).toHaveBeenCalledTimes(2)
})
it('compares against a snapshot taken before async revalidation', async () => {
  const { load, verify } = setup()
  send.mockResolvedValueOnce(Response.json(data)).mockResolvedValueOnce(Response.json({ ...entry, title: '変更後' }))
  const first = await load()
  if ('error' in first) throw Error(first.error)
  const item = first.items[0]!
  const pending = verify(item)
  if (item.value !== 'deleted') item.value.title = '変更後'
  expect(await pending).toEqual({ error: 'changed' })
})
it.each([true, false])('verifies an unchanged observation, deleted=%s', async (deleted) => {
  const { load, verify } = setup()
  const row = { ...entry, deleted }
  send.mockResolvedValueOnce(Response.json({ ...data, items: [row] })).mockResolvedValueOnce(Response.json(row))
  const first = await load()
  if ('error' in first) throw Error(first.error)
  expect(await verify(first.items[0]!)).toEqual(first.items[0])
})
it('indicates the limit without starting a 101st request', async () => {
  const { load } = setup()
  send.mockImplementation(async () => Response.json({ kind: data.kind, nextPageToken: String(send.mock.calls.length) }))
  let page = await load()
  for (let i = 1; i < 100; i++) {
    if ('error' in page) throw Error(page.error)
    page = await page.next!()
  }
  expect(page).toMatchObject({ incomplete: true })
  expect(page).not.toHaveProperty('next')
  expect(send).toHaveBeenCalledTimes(100)
})
