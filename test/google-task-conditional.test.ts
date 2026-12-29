import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, newResetId } from '../src/config'
import { googleConditional } from '../src/google-task-conditional'
import { googleTaskBody } from '../src/google-task-create'
import { googleTaskObservation } from '../src/google-task-observation'

const account = newResetId()
const token = 'synthetic-access'
const settings = DEFAULT_SETTINGS
const signal = new AbortController().signal
const source = { account, token, settings, signal, current: () => true }
const task = { kind: 'tasks#task', title: '本を返す', status: 'needsAction', etag: '"v1"', id: 'one' }
const shared = { title: task.title, due: null, done: false }
const page = { kind: 'tasks#tasks', items: [{ id: 'one' }] }
const send = vi.fn<typeof fetch>()
let version: string
const { prepare } = googleConditional(source, 'inbox', 'one', async () => {})
beforeEach(async () => {
  vi.stubGlobal('fetch', send.mockReset())
  version = (await googleTaskObservation(task, settings, token))!.version
})
afterEach(() => {
  vi.unstubAllGlobals()
})
it('changes only the selected fields and never replays', async () => {
  send.mockResolvedValueOnce(Response.json(task)).mockResolvedValueOnce(Response.json({ ...task, title: '返却' }))
  const apply = await prepare(version, shared, false)
  const body = googleTaskBody({ title: '返却', due: null })
  await apply(body)
  expect(new URL(String(send.mock.calls[1]?.[0])).searchParams.get('fields')).toBe(
    'id,kind,etag,title,status,due,deadline,deleted,assignmentInfo',
  )
  expect(JSON.parse(body)).toEqual({ title: '返却', deadline: null })
  expect(send.mock.calls[1]?.[1]).toMatchObject({ method: 'PATCH', body, headers: { 'If-Match': task.etag } })
  await expect(apply(body)).rejects.toBe('changed')
  expect(send).toHaveBeenCalledTimes(2)
})
it('checks later pages for children before a write', async () => {
  send
    .mockResolvedValueOnce(Response.json({ ...page, nextPageToken: 'later' }))
    .mockResolvedValueOnce(Response.json({ ...page, items: [{ id: 'two', parent: 'one' }] }))
  await expect(prepare(version, shared, true)).rejects.toBe('changed')
  expect(send).toHaveBeenCalledTimes(2)
  expect(String(send.mock.calls[1]?.[0])).toContain('pageToken=later')
})
it.each([
  { ...task, title: '別の項目' },
  { ...task, etag: '"v2"' },
  { ...task, parent: 'two' },
  { ...task, deleted: true },
  { ...task, id: 'other' },
])('refuses a changed or non-standalone item %o', async (item) => {
  send.mockResolvedValueOnce(Response.json(item))
  await expect(prepare(version, shared, false)).rejects.toBeDefined()
  expect(send).toHaveBeenCalledOnce()
})
it('accepts a successful empty DELETE response', async () => {
  send
    .mockResolvedValueOnce(Response.json(page))
    .mockResolvedValueOnce(Response.json(task))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  const apply = await prepare(version, shared, true)
  await expect(apply()).resolves.toBeNull()
  expect(send.mock.calls[2]?.[1]).toMatchObject({ method: 'DELETE', headers: { 'If-Match': task.etag } })
  expect(send.mock.calls[2]?.[1]?.body).toBeUndefined()
})
it.each([401, 404, 412, 429, 500])('never retries deletion for %i', async (status) => {
  send
    .mockResolvedValueOnce(Response.json(page))
    .mockResolvedValueOnce(Response.json(task))
    .mockResolvedValueOnce(new Response(null, { status }))
  const apply = await prepare(version, shared, true)
  await expect(apply()).rejects.toBeDefined()
  expect(send).toHaveBeenCalledTimes(3)
})
