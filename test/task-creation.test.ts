import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { AppDB } from '../src/db'
import {
  commitIncoming,
  reserveTaskCreation,
  resolveTaskCreation,
  type Selection,
  selectTaskList,
} from '../src/task-links'
import { changeTask, TaskExpired, type TaskRow } from '../src/tasks'

let db: AppDB
let selection: Selection
const active = () => true
const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const owner = { active, settings }
const target = { account: 'a', list: 'b' }
const value = { title: '確認項目', due: null, done: false }
const result = { value, remote: 'item', version: 'v1' }
const row: TaskRow = {
  id: 'local',
  revision: 1,
  title: value.title,
  due: null,
  createdAt: 1,
  urgent: true,
  category: '勉強',
  status: 'open',
}
const reserve = () => reserveTaskCreation(db, selection, row, owner)
beforeEach(async () => {
  db = new AppDB(crypto.randomUUID())
  selection = (await selectTaskList(db, 'google', undefined, target, active))!
  await db.tasks.add(row)
})
afterEach(async () => {
  await db.delete()
})
it('allows one dispatch and binds only the verified result', async () => {
  const { id, take } = await reserve()
  expect(await take()).toEqual(value)
  await expect(take()).rejects.toThrow(TaskExpired)
  await expect(
    resolveTaskCreation(db, selection, id, { ...result, value: { ...value, done: true } }, owner),
  ).rejects.toThrow(TaskExpired)
  expect(await db.taskLinks.count()).toBe(0)
  await resolveTaskCreation(db, selection, id, result, owner)
  expect(await db.taskLinks.get(row.id)).toMatchObject({ remote: 'item', baseline: value })
  expect((await db.taskSelections.get('google'))?.pending).toBeUndefined()
})
it('prevents duplicate writes, cross-service copies and imports after restart', async () => {
  const { id } = await reserve()
  db.close()
  await db.open()
  selection = (await db.taskSelections.get('google'))!
  expect(selection.pending?.id).toBe(id)
  expect(JSON.stringify(selection)).not.toContain(value.title)
  await expect(reserve()).rejects.toThrow(TaskExpired)
  const other = (await selectTaskList(db, 'todoist', undefined, target, active))!
  await expect(reserveTaskCreation(db, other, row, owner)).rejects.toThrow(TaskExpired)
  await expect(commitIncoming(db, { selection, kind: 'createLocal', ...result }, settings, active)).rejects.toThrow(
    TaskExpired,
  )
  await resolveTaskCreation(db, selection, id, 'abandon', owner)
  await expect(reserve()).rejects.toThrow(TaskExpired)
})
it.each(['edit', 'remove', 'disconnect', 'abandon'] as const)(
  'rejects stale dispatch or late binding after %s',
  async (kind) => {
    const { id, take } = await reserve()
    if (kind === 'edit') await changeTask(db, row, 'done', active)
    if (kind === 'remove') await changeTask(db, row, 'remove', active)
    if (kind === 'disconnect') await selectTaskList(db, 'google', selection.generation, null, active)
    if (kind === 'abandon') await resolveTaskCreation(db, selection, id, 'abandon', owner)
    await expect(take()).rejects.toThrow(TaskExpired)
    await expect(resolveTaskCreation(db, selection, id, result, owner)).rejects.toThrow(TaskExpired)
    expect(await db.taskLinks.count()).toBe(0)
  },
)
it('serializes simultaneous creates across services and database handles', async () => {
  const other = (await selectTaskList(db, 'caldav', undefined, target, active))!
  const second = new AppDB(db.name)
  try {
    await second.open()
    const outcomes = await Promise.allSettled([reserve(), reserveTaskCreation(second, other, row, owner)])
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1)
    expect((await db.taskSelections.toArray()).filter((s) => s.pending)).toHaveLength(1)
  } finally {
    second.close()
  }
})

import Dexie from 'dexie'

it('expires other list previews even after abandoning an unknown creation', async () => {
  const other = (await selectTaskList(db, 'todoist', undefined, target, active))!
  const attempt = await reserve()
  await attempt.take()
  await resolveTaskCreation(db, selection, attempt.id, 'abandon', owner)
  await expect(reserveTaskCreation(db, other, row, owner)).rejects.toThrow(TaskExpired)
})
it('rechecks screen lifetime after the read transaction completes', async () => {
  let closed = false
  const attempt = await reserveTaskCreation(db, selection, row, {
    settings,
    active: () => {
      const tx = Dexie.currentTransaction
      if (tx?.mode === 'readonly')
        tx.on('complete', () => {
          closed = true
        })
      return !closed
    },
  })
  await expect(attempt.take()).rejects.toThrow(TaskExpired)
  expect(closed).toBe(true)
})
it('requires a committed reservation outside an enclosing transaction', async () => {
  await expect(db.transaction('rw', db.tables, () => reserve())).rejects.toThrow(TaskExpired)
  const attempt = await reserve()
  await expect(db.transaction('rw', db.tables, () => attempt.take())).rejects.toThrow(TaskExpired)
})
it.each(['account', 'list', 'remote', 'version'])('rejects a credential in %s', async (key) => {
  const secret = 'g2dav_' + 'x'.repeat(43)
  if (key === 'account' || key === 'list') {
    await expect(async () =>
      selectTaskList(db, 'google', selection.generation, { ...target, [key]: secret }, active),
    ).rejects.toThrow()
    expect(await db.taskSelections.get('google')).toEqual(selection)
  } else {
    const attempt = await reserve()
    await expect(resolveTaskCreation(db, selection, attempt.id, { ...result, [key]: secret }, owner)).rejects.toThrow(
      TaskExpired,
    )
    expect(await db.taskLinks.count()).toBe(0)
  }
})
it.each([null, { account: 'a', list: 'next' }])(
  'invalidates previews opened during a pending creation when changing selection %#',
  async (next) => {
    const attempt = await reserve()
    await attempt.take()
    const other = (await selectTaskList(db, 'todoist', undefined, target, active))!
    await selectTaskList(db, 'google', selection.generation, next, active)
    await expect(reserveTaskCreation(db, other, row, owner)).rejects.toThrow(TaskExpired)
  },
)
