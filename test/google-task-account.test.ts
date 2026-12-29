import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, newResetId, SettingsSchema } from '../src/config'
import { AppDB, deleteAllData } from '../src/db'
import { googleTaskAccountCurrent, replaceGoogleTaskAccount, selectGoogleTaskList } from '../src/google-task-account'
import { commitIncoming, type Selection, selectTaskList } from '../src/task-links'
import { TaskExpired } from '../src/tasks'

const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
let db: AppDB
let selected: Selection
const active = () => true
const account = newResetId()
const target = { account, list: 'inbox' }
beforeEach(async () => {
  db = new AppDB(crypto.randomUUID())
  await replaceGoogleTaskAccount(db, null, account, active)
  selected = (await selectGoogleTaskList(db, undefined, target, active))!
})
afterEach(async () => {
  await db.delete()
})
it('disconnects Google without deleting tasks or another selection', async () => {
  const other = await selectTaskList(db, 'todoist', undefined, target, active)
  const id = await commitIncoming(
    db,
    {
      selection: selected,
      kind: 'createLocal',
      value: { title: '準備', due: null, done: false },
      remote: 'item',
      version: 'one',
    },
    settings,
    active,
  )
  await replaceGoogleTaskAccount(db, account, null, active)
  expect(await db.taskLinks.count()).toBe(0)
  expect(await db.tasks.get(id)).toBeDefined()
  expect(await db.taskSelections.toArray()).toEqual([other])
  expect(await googleTaskAccountCurrent(db, account)).toBe(false)
  await expect(selectGoogleTaskList(db, undefined, target, active)).rejects.toThrow(TaskExpired)
})
it('blocks a late disconnect or selection against the new account', async () => {
  const next = newResetId()
  await replaceGoogleTaskAccount(db, account, next, active)
  const chosen = await selectGoogleTaskList(db, undefined, { ...target, account: next }, active)
  await expect(replaceGoogleTaskAccount(db, account, null, active)).rejects.toThrow(TaskExpired)
  await expect(selectGoogleTaskList(db, chosen!.generation, target, active)).rejects.toThrow(TaskExpired)
  expect(await db.taskSelections.get('google')).toEqual(chosen)
})
it('rolls back invalidation if the screen expires', async () => {
  let calls = 0
  await expect(replaceGoogleTaskAccount(db, account, null, () => ++calls < 4)).rejects.toThrow(TaskExpired)
  expect(await db.taskSelections.get('google')).toEqual(selected)
  expect(await googleTaskAccountCurrent(db, account)).toBe(true)
})
it('invalidates on full deletion', async () => {
  await deleteAllData(db)
  expect(await googleTaskAccountCurrent(db, account)).toBe(false)
})

import { resetTaskConnections } from '../src/task-links'

it('does not run a settings reset while a full deletion is pending', async () => {
  await db.deletion.put({ scope: 'all', id: newResetId() })
  await expect(resetTaskConnections(db)).rejects.toThrow(TaskExpired)
  expect(await db.taskSelections.get('google')).toEqual(selected)
  expect(await googleTaskAccountCurrent(db, account)).toBe(true)
})
