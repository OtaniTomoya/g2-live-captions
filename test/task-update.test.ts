import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { AppDB } from '../src/db'
import {
  commitIncoming,
  reserveLinkedWrite,
  resolveLinkedWrite,
  type Selection,
  selectTaskList,
} from '../src/task-links'
import type { SharedTask } from '../src/task-sync'
import { changeTask, TaskExpired } from '../src/tasks'

describe('linked operation', () => {
  let db: AppDB
  let selection: Selection
  let local: string
  const active = () => true
  const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
  const owner = { settings, active }
  const value = { title: '資料', due: null, done: false }
  const updated = { ...value, done: true }
  const remote = 'r'
  const version = 'v1'
  beforeEach(async () => {
    db = new AppDB(crypto.randomUUID())
    selection = (await selectTaskList(db, 'google', undefined, { account: 'a', list: 'b' }, active))!
    local = await commitIncoming(db, { selection, remote, version, kind: 'createLocal', value }, settings, active)
  })
  afterEach(async () => {
    await db.delete()
  })
  async function review(approved: SharedTask | 'deleted') {
    const expected = (await db.tasks.get(local))!
    const { stamp } = (await db.taskLinks.get(local))!
    return { expected, selection, remote, version, stamp, value, approved }
  }
  async function complete() {
    await changeTask(db, (await db.tasks.get(local))!, 'done', active)
  }
  it('refuses linked reservations and dispatch inside an enclosing transaction', async () => {
    await complete()
    const action = await review(updated)
    await expect(db.transaction('rw', db.tables, () => reserveLinkedWrite(db, action, owner))).rejects.toThrow(
      TaskExpired,
    )
    const attempt = await reserveLinkedWrite(db, action, owner)
    await expect(db.transaction('rw', db.tables, () => attempt.take())).rejects.toThrow(TaskExpired)
  })
  it('only patches local edits and adopts the other edits on verified success', async () => {
    await complete()
    const title = '配布資料'
    const approved = { ...updated, title }
    const action = { ...(await review(approved)), value: { ...value, title }, version: 'v2' }
    const { take, id } = await reserveLinkedWrite(db, action, owner)
    expect(await take()).toEqual({ remote, version: 'v2', kind: 'update', patch: { done: true } })
    await expect(take()).rejects.toThrow(TaskExpired)
    await expect(reserveLinkedWrite(db, action, owner)).rejects.toThrow(TaskExpired)
    await expect(
      resolveLinkedWrite(db, selection, local, id, { remote, version: 'v3', value: updated }, owner),
    ).rejects.toThrow(TaskExpired)
    await resolveLinkedWrite(db, selection, local, id, { remote, version: 'v3', value: approved }, owner)
    expect(await db.tasks.get(local)).toMatchObject({ title, status: 'done' })
    expect(await db.taskLinks.get(local)).toMatchObject({ version: 'v3', baseline: approved })
  })
  it('requires matching full version for removal and explicit deletion proof', async () => {
    const action = await review('deleted')
    await expect(reserveLinkedWrite(db, { ...action, version: 'v2' }, owner)).rejects.toThrow(TaskExpired)
    const { take, id } = await reserveLinkedWrite(db, action, owner)
    expect(await take()).toEqual({ remote, version, kind: 'delete' })
    await expect(resolveLinkedWrite(db, selection, local, id, { remote, version, value }, owner)).rejects.toThrow(
      TaskExpired,
    )
    expect(await db.tasks.count()).toBe(1)
    await resolveLinkedWrite(db, selection, local, id, { remote, deleted: true }, owner)
    expect(await db.tasks.count()).toBe(0)
    expect(await db.taskLinks.count()).toBe(0)
  })
  it.each(['edit', 'disconnect', 'remove', 'abandon'] as const)(
    'protects against late deletion after %s',
    async (kind) => {
      const action = await review('deleted')
      const { id, take } = await reserveLinkedWrite(db, action, owner)
      if (kind === 'edit') await complete()
      if (kind === 'disconnect') await selectTaskList(db, 'google', selection.generation, null, active)
      if (kind === 'remove') await changeTask(db, action.expected, 'remove', active)
      if (kind === 'abandon') await resolveLinkedWrite(db, selection, local, id, 'abandon', owner)
      await expect(take()).rejects.toThrow(TaskExpired)
      await expect(resolveLinkedWrite(db, selection, local, id, { remote, deleted: true }, owner)).rejects.toThrow(
        TaskExpired,
      )
      expect(await db.tasks.count()).toBe(kind === 'remove' ? 0 : 1)
    },
  )
})
