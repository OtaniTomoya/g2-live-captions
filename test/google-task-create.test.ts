import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, newResetId, SettingsSchema } from '../src/config'
import { AppDB } from '../src/db'
import { replaceGoogleTaskAccount, selectGoogleTaskList } from '../src/google-task-account'
import type { Selection } from '../src/task-links'
import { TaskExpired } from '../src/tasks'

const account = newResetId()
const settings = SettingsSchema.parse({
  ...DEFAULT_SETTINGS,
  googleTasks: {
    generation: account,
    origin: 'https://tasks.invalid',
    envelope: 'A'.repeat(16) + '.' + 'b'.repeat(32),
  },
})
let db: AppDB
let selected: Selection
let live: boolean
const active = () => live
const target = { account, list: 'inbox' }
const token = 'synthetic-access'
const task = { kind: 'tasks#task', id: 'one', etag: '"version"', title: '本を返す', status: 'needsAction' }
const send = vi.fn<typeof fetch>()

import { abandonGoogleCreation, googleCreation } from '../src/google-task-create'
import { googleTaskObservation } from '../src/google-task-observation'

const local = {
  id: 'private-id',
  revision: 1,
  status: 'done' as const,
  title: task.title,
  category: '仕事' as const,
  urgent: true,
  due: '2028-02-29',
  createdAt: 1,
}
const result = { ...task, status: 'completed', deadline: { date: { year: 2028, month: 2, day: 29 } } }
const source = { account, settings, token, current: active, signal: new AbortController().signal }
function client() {
  return googleCreation({ db, source, verify: async () => true, rejectAccess: vi.fn() }, selected)
}
beforeEach(async () => {
  vi.stubGlobal('fetch', send.mockReset())
  live = true
  db = new AppDB(crypto.randomUUID())
  await replaceGoogleTaskAccount(db, null, account, active)
  selected = (await selectGoogleTaskList(db, undefined, target, active))!
  await db.tasks.add(local)
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await db.delete()
})
it('sends only shared fields and confirms with a separate read', async () => {
  send.mockResolvedValueOnce(Response.json(result, { status: 201 })).mockResolvedValueOnce(Response.json(result))
  await client().create(local)
  expect(send).toHaveBeenCalledTimes(2)
  const [url, init] = send.mock.calls[0]!
  expect(url).toBe('https://tasks.googleapis.com/tasks/v1/lists/inbox/tasks')
  expect(init).toMatchObject({ credentials: 'omit', redirect: 'error', method: 'POST', referrerPolicy: 'no-referrer' })
  expect(JSON.parse(String(init?.body))).toEqual({ title: local.title, status: 'completed', deadline: result.deadline })
  expect(await db.taskLinks.get(local.id)).toMatchObject({ remote: task.id })
  expect((await db.taskSelections.get('google'))?.pending).toBeUndefined()
})
it.each(['timeout', 'stale', 'edit', 'lost'])(
  'retains the unconfirmed operation after %s and refuses replay',
  async (reason) => {
    send
      .mockImplementationOnce(async () => {
        if (reason === 'timeout') throw Error('private')
        if (reason === 'edit') await db.tasks.update(local.id, { revision: 2, title: '買い物' })
        return Response.json(result)
      })
      .mockResolvedValueOnce(
        reason === 'lost'
          ? new Response(null, { status: 404 })
          : Response.json({ ...result, etag: reason === 'stale' ? '"new"' : result.etag }),
      )
    await expect(client().create(local)).rejects.toThrow(TaskExpired)
    const saved = await db.taskSelections.get('google')
    expect(saved?.pending?.local).toBe(local.id)
    await expect(client().create(local)).rejects.toThrow(TaskExpired)
    expect(send.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
    expect(await db.taskLinks.count()).toBe(0)
    await abandonGoogleCreation(db, selected, saved!.pending!.id, settings, active)
    expect((await db.taskSelections.get('google'))?.pending).toBeUndefined()
  },
)
it('recovers a manually selected exact result without reissuing the write', async () => {
  send.mockRejectedValueOnce(Error()).mockResolvedValueOnce(Response.json(result))
  await expect(client().create(local)).rejects.toThrow()
  const saved = await db.taskSelections.get('google')
  await client().reconcile(saved!.pending!.id, (await googleTaskObservation(result, settings, token))!)
  expect(await db.taskLinks.get(local.id)).toMatchObject({ remote: result.id })
  expect(send).toHaveBeenCalledTimes(2)
})
it.each(['invalid', 'hidden', 'secret', 'long', 'year'])(
  'rejects unsupported %s before creating a pending attempt',
  async (reason) => {
    const title =
      reason === 'hidden'
        ? '⠀'
        : reason === 'secret'
          ? token
          : reason === 'long'
            ? 'き'.repeat(1025)
            : reason === 'invalid'
              ? ''
              : local.title
    const row = { ...local, title, due: reason === 'year' ? '0000-03-01' : local.due }
    await db.tasks.put(row)
    await expect(client().create(row)).rejects.toThrow(TaskExpired)
    expect(send).not.toHaveBeenCalled()
    expect((await db.taskSelections.get('google'))?.pending).toBeUndefined()
  },
)
it('reserves exactly once across concurrent clicks', async () => {
  send.mockResolvedValueOnce(Response.json(result)).mockResolvedValueOnce(Response.json(result))
  const attempts = await Promise.allSettled([client().create(local), client().create(local)])
  expect(attempts.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
  expect(send.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
})
it('never binds an old creation after a list replacement during readback', async () => {
  send.mockResolvedValueOnce(Response.json(result)).mockImplementationOnce(async () => {
    await selectGoogleTaskList(db, selected.generation, { account, list: 'two' }, active)
    return Response.json(result)
  })
  await expect(client().create(local)).rejects.toThrow(TaskExpired)
  expect(await db.taskLinks.count()).toBe(0)
  expect((await db.taskSelections.get('google'))?.list).toBe('two')
  expect(await db.tasks.get(local.id)).toEqual(local)
})
it('does not dispatch after invalidation following a committed reservation', async () => {
  const verify = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  await expect(googleCreation({ db, source, verify, rejectAccess: vi.fn() }, selected).create(local)).rejects.toThrow(
    TaskExpired,
  )
  expect(send).not.toHaveBeenCalled()
  expect((await db.taskSelections.get('google'))?.pending?.local).toBe(local.id)
})
it('keeps a delayed POST from claiming a newer attempt after explicit abandonment', async () => {
  let release!: (r: Response) => void
  send.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve
      }),
  )
  const original = expect(client().create(local)).rejects.toThrow()
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
  const first = (await db.taskSelections.get('google'))!.pending!
  await abandonGoogleCreation(db, selected, first.id, settings, active)
  selected = (await db.taskSelections.get('google'))!
  send.mockRejectedValueOnce(Error('offline'))
  await expect(client().create(local)).rejects.toThrow()
  const pending = (await db.taskSelections.get('google'))!.pending!
  expect(pending.id).not.toBe(first.id)
  release(Response.json(result))
  await original
  expect(send).toHaveBeenCalledTimes(2)
  expect((await db.taskSelections.get('google'))?.pending).toEqual(pending)
  expect(await db.taskLinks.count()).toBe(0)
})
it('preserves a civil deadline across the year boundary and accepts exactly 1024 characters', async () => {
  const row = { ...local, title: '返'.repeat(1024), due: '2027-01-01' }
  await db.tasks.put(row)
  const remote = { ...result, title: row.title, deadline: { date: { year: 2027, month: 1, day: 1 } } }
  send.mockResolvedValueOnce(Response.json(remote)).mockResolvedValueOnce(Response.json(remote))
  await client().create(row)
  expect(JSON.parse(String(send.mock.calls[0]![1]?.body)).deadline).toEqual(remote.deadline)
  expect((await db.taskLinks.get(local.id))?.baseline.due).toBe(row.due)
})
it('leaves the attempt pending if Google changes the submitted title', async () => {
  const changed = { ...result, title: '変更された題名' }
  send.mockResolvedValueOnce(Response.json(changed)).mockResolvedValueOnce(Response.json(changed))
  await expect(client().create(local)).rejects.toThrow()
  expect(await db.taskLinks.count()).toBe(0)
  expect((await db.taskSelections.get('google'))?.pending?.local).toBe(local.id)
})
it('can release an uncertain creation offline after local deletion, but only while active', async () => {
  send.mockRejectedValueOnce(Error())
  await expect(client().create(local)).rejects.toThrow()
  const id = (await db.taskSelections.get('google'))!.pending!.id
  await db.tasks.delete(local.id)
  live = false
  await expect(abandonGoogleCreation(db, selected, id, settings, active)).rejects.toThrow(TaskExpired)
  live = true
  await abandonGoogleCreation(db, selected, id, settings, active)
  expect(send).toHaveBeenCalledOnce()
  expect((await db.taskSelections.get('google'))?.pending).toBeUndefined()
})
