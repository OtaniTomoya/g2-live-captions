import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, newResetId, SettingsSchema } from '../src/config'
import { AppDB } from '../src/db'
import { replaceGoogleTaskAccount, selectGoogleTaskList } from '../src/google-task-account'
import { reviewImport } from '../src/google-task-import'
import { googleTaskItems } from '../src/google-task-items'
import { googleTaskObservation } from '../src/google-task-observation'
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
const reader = googleTaskItems(
  { account, settings, token, current: active, signal: new AbortController().signal },
  target.list,
)
beforeEach(async () => {
  vi.stubGlobal('fetch', send.mockReset())
  live = true
  db = new AppDB(crypto.randomUUID())
  await replaceGoogleTaskAccount(db, null, account, active)
  selected = (await selectGoogleTaskList(db, undefined, target, active))!
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await db.delete()
})
async function plan(row: object = task) {
  const item = await googleTaskObservation(row, settings, token)
  return reviewImport({ db, settings, active, verified: async () => true }, selected, item!, reader)
}
async function create() {
  const action = await plan()
  expect(action?.kind).toBe('createLocal')
  send.mockResolvedValueOnce(Response.json(task))
  const id = await action!.apply!()
  await expect(action!.apply!()).rejects.toThrow(TaskExpired)
  expect(await db.tasks.get(id)).toMatchObject({ title: task.title, status: 'open', imported: true })
  return id
}
it('creates, completes and removes only the linked local copy after confirmation', async () => {
  const id = await create()
  const done = { ...task, status: 'completed', etag: '"second"' }
  const action = await plan(done)
  expect(action?.kind).toBe('updateLocal')
  send.mockResolvedValueOnce(Response.json(done))
  await action!.apply!()
  expect((await db.tasks.get(id))?.status).toBe('done')
  const deleted = { ...done, deleted: true, etag: '"third"' }
  const remove = await plan(deleted)
  expect(remove?.kind).toBe('deleteLocal')
  send.mockResolvedValueOnce(Response.json(deleted))
  await remove!.apply!()
  expect(await db.tasks.count()).toBe(0)
  expect(await db.taskLinks.count()).toBe(0)
  expect(await plan(deleted)).toBeNull()
})
it.each(['disconnect', 'list', 'account', 'cancel', 'changed'])('rejects %s while verifying', async (reason) => {
  const action = await plan()
  send.mockImplementationOnce(async () => {
    if (reason === 'disconnect') await replaceGoogleTaskAccount(db, account, null, active)
    if (reason === 'list') await selectGoogleTaskList(db, selected.generation, { account, list: 'two' }, active)
    if (reason === 'account') await db.googleTasksEpoch.put({ id: 'current', revision: null })
    if (reason === 'cancel') live = false
    return Response.json(reason === 'changed' ? { ...task, etag: '"changed"' } : task)
  })
  await expect(action!.apply!()).rejects.toThrow(TaskExpired)
  expect(await db.tasks.count()).toBe(0)
  expect(await db.taskLinks.count()).toBe(0)
})
it('serializes two approvals of the same unlinked task', async () => {
  const first = await plan(),
    second = await plan()
  send.mockImplementation(async () => Response.json(task))
  const outcomes = await Promise.allSettled([first!.apply!(), second!.apply!()])
  expect(outcomes.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
  expect(await db.tasks.count()).toBe(1)
  expect(await db.taskLinks.count()).toBe(1)
})
it.each(['delete', 'edit'])('preserves a local edit during a remote %s review', async (kind) => {
  const id = await create()
  const next = { ...task, deleted: kind === 'delete', title: '別の本', etag: '"next"' }
  const action = await plan(next)
  send.mockImplementationOnce(async () => {
    await db.tasks.update(id, { revision: 2, title: '記録' })
    return Response.json(next)
  })
  const link = await db.taskLinks.get(id)
  await expect(action!.apply!()).rejects.toThrow(TaskExpired)
  expect(await db.tasks.get(id)).toMatchObject({ revision: 2, title: '記録' })
  expect(await db.taskLinks.get(id)).toEqual(link)
  expect(await plan(next)).toMatchObject({ kind: 'conflict', apply: undefined })
})
it('will not fetch if the selected list has changed before approval', async () => {
  const action = await plan()
  await selectGoogleTaskList(db, selected.generation, { account, list: 'other' }, active)
  await expect(action!.apply!()).rejects.toThrow(TaskExpired)
  expect(send).not.toHaveBeenCalled()
})
it('rejects a mismatched reader even if the service reuses a task id', async () => {
  const item = await googleTaskObservation(task, settings, token)
  const wrong = googleTaskItems(
    { account, token, settings, current: active, signal: new AbortController().signal },
    'wrong',
  )
  await expect(
    reviewImport({ db, settings, active, verified: async () => true }, selected, item!, wrong),
  ).rejects.toThrow(TaskExpired)
  expect(send).not.toHaveBeenCalled()
})
it('rolls back after an interrupted link write', async () => {
  const action = await plan()
  send.mockResolvedValueOnce(Response.json(task))
  vi.spyOn(db.taskLinks, 'put').mockRejectedValueOnce(Error())
  await expect(action!.apply!()).rejects.toThrow()
  expect(await db.tasks.count()).toBe(0)
  expect(await db.taskSelections.get('google')).toEqual(selected)
})
it.each([404, 410, 'other', 'content', 'reconnect'] as const)(
  'consumes the approval without local effects after %s',
  async (reason) => {
    const action = await plan()
    send.mockImplementationOnce(async () => {
      if (typeof reason === 'number') return new Response(null, { status: reason })
      if (reason === 'reconnect') {
        await replaceGoogleTaskAccount(db, account, null, active)
        const next = newResetId()
        await replaceGoogleTaskAccount(db, null, next, active)
        const chosen = await selectGoogleTaskList(db, undefined, { account: next, list: target.list }, active)
        expect(chosen?.generation).not.toBe(selected.generation)
      }
      return Response.json(
        reason === 'other' ? { ...task, id: 'other' } : reason === 'content' ? { ...task, title: '変更後' } : task,
      )
    })
    await expect(action!.apply!()).rejects.toThrow(TaskExpired)
    await expect(action!.apply!()).rejects.toThrow(TaskExpired)
    expect(send).toHaveBeenCalledTimes(1)
    expect(await db.tasks.count()).toBe(0)
    expect(await db.taskLinks.count()).toBe(0)
  },
)
