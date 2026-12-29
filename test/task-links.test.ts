import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { AppDB, deleteAllData, deleteSession } from '../src/db'
import { commitIncoming, type Selection, selectTaskList } from '../src/task-links'
import { changeTask, TaskExpired } from '../src/tasks'

let db: AppDB
let selection: Selection
const active = () => true
const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const target = { account: 'a', list: 'b' }
const value = { title: '資料を探す', due: null, done: false }
const receipt = () => ({ selection, kind: 'createLocal' as const, value, remote: 'item', version: 'v1' })
const add = () => commitIncoming(db, receipt(), settings, active)
beforeEach(async () => {
  db = new AppDB(crypto.randomUUID())
  selection = (await selectTaskList(db, 'google', undefined, target, active))!
})
afterEach(async () => {
  await db.delete()
})
async function snapshot() {
  const expected = (await db.tasks.toArray())[0]!
  const { stamp } = (await db.taskLinks.get(expected.id))!
  return { ...receipt(), expected, stamp, version: 'v2' }
}
it('serializes simultaneous approvals', async () => {
  const results = await Promise.allSettled([add(), add()])
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
  expect(await db.tasks.count()).toBe(1)
  expect(await db.taskLinks.count()).toBe(1)
})
it('advances the link only with a verified local change', async () => {
  const id = await add()
  const changed = { ...(await snapshot()), kind: 'updateLocal' as const, value: { ...value, done: true } }
  await commitIncoming(db, changed, settings, active)
  expect(await db.taskLinks.get(id)).toMatchObject({ revision: 3, version: 'v2', baseline: changed.value })
  await expect(commitIncoming(db, changed, settings, active)).rejects.toThrow(TaskExpired)
  await commitIncoming(db, { ...(await snapshot()), kind: 'deleteLocal', version: 'v3' }, settings, active)
  expect(await db.tasks.count()).toBe(0)
  expect(await db.taskLinks.count()).toBe(0)
})
it('rolls back the task on binding failure', async () => {
  db.taskLinks.hook('creating', () => {
    throw Error('write')
  })
  await expect(add()).rejects.toThrow('write')
  expect(await db.tasks.count()).toBe(0)
})
it.each([null, target])('rejects stale imports after selection change %#', async (next) => {
  await add()
  await selectTaskList(db, 'google', selection.generation, next, active)
  await expect(add()).rejects.toThrow(TaskExpired)
  expect(await db.tasks.count()).toBe(1)
  expect(await db.taskLinks.count()).toBe(0)
})
it('preserves private edits on remote deletion and forgets local removals', async () => {
  const id = await add()
  const row = (await db.tasks.get(id))!
  await changeTask(db, row, { ...row, urgent: true }, active)
  await expect(commitIncoming(db, { ...(await snapshot()), kind: 'deleteLocal' }, settings, active)).rejects.toThrow(
    TaskExpired,
  )
  expect(await db.taskLinks.count()).toBe(1)
  await changeTask(db, (await db.tasks.get(id))!, 'remove', active)
  expect(await db.taskLinks.count()).toBe(0)
})
it('forgets links with source sessions', async () => {
  const id = await add()
  await db.tasks.update(id, { sessionId: 'session' })
  await deleteSession(db, 'session')
  expect(await db.taskLinks.count()).toBe(0)
})
it('invalidates old approvals on full erase, even after reselecting the same list', async () => {
  await add()
  await deleteAllData(db)
  expect(await db.taskLinks.count()).toBe(0)
  expect(await db.taskSelections.count()).toBe(0)
  await selectTaskList(db, 'google', undefined, target, active)
  await expect(add()).rejects.toThrow(TaskExpired)
  expect(await db.tasks.count()).toBe(0)
})
it('does not replay a consumed import after a local removal', async () => {
  const id = await add()
  await changeTask(db, (await db.tasks.get(id))!, 'remove', active)
  await expect(add()).rejects.toThrow(TaskExpired)
  expect(await db.tasks.count()).toBe(0)
  selection = (await db.taskSelections.get('google'))!
  expect(await add()).not.toBe(id)
})
it('isolates matching remote IDs across services', async () => {
  await add()
  const other = (await selectTaskList(db, 'todoist', undefined, target, active))!
  const id = await commitIncoming(db, { ...receipt(), selection: other }, settings, active)
  expect(await db.taskLinks.count()).toBe(2)
  await selectTaskList(db, 'google', selection.generation, null, active)
  expect((await db.taskLinks.toArray()).map((row) => row.local)).toEqual([id])
})
it.each(['account', 'list', 'generation'] as const)('requires the approved %s', async (field) => {
  await expect(
    commitIncoming(db, { ...receipt(), selection: { ...selection, [field]: 'other' } }, settings, active),
  ).rejects.toThrow(TaskExpired)
  expect(await db.tasks.count()).toBe(0)
})
it('advances a converged baseline without rewriting the local task, then accepts an external reversal', async () => {
  const id = await add()
  await changeTask(db, (await db.tasks.get(id))!, 'done', active)
  const matched = { ...(await snapshot()), kind: 'same' as const, value: { ...value, done: true } }
  await commitIncoming(db, matched, settings, active)
  expect(await db.tasks.get(id)).toEqual(matched.expected)
  expect(await db.taskLinks.get(id)).toMatchObject({
    revision: matched.expected.revision,
    baseline: matched.value,
    version: 'v2',
  })
  await expect(commitIncoming(db, matched, settings, active)).rejects.toThrow(TaskExpired)
  await commitIncoming(db, { ...(await snapshot()), kind: 'updateLocal', version: 'v3', value }, settings, active)
  expect((await db.tasks.get(id))?.status).toBe('open')
})
it('refuses a stale or mismatched agreement', async () => {
  const id = await add()
  const matched = { ...(await snapshot()), kind: 'same' as const }
  await expect(commitIncoming(db, { ...matched, value: { ...value, done: true } }, settings, active)).rejects.toThrow(
    TaskExpired,
  )
  await changeTask(db, matched.expected, 'done', active)
  await expect(commitIncoming(db, matched, settings, active)).rejects.toThrow(TaskExpired)
  expect((await db.taskLinks.get(id))?.version).toBe('v1')
})
