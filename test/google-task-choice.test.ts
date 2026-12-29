import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, newResetId, SettingsSchema } from '../src/config'
import { AppDB } from '../src/db'
import { replaceGoogleTaskAccount, selectGoogleTaskList } from '../src/google-task-account'
import { commitIncoming, type Selection } from '../src/task-links'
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

import { commitChoice, reviewChoice } from '../src/google-task-choice'

it('keeps existing bindings when reselecting and allows offline clearing', async () => {
  const id = await commitIncoming(
    db,
    {
      selection: selected,
      kind: 'createLocal',
      remote: 'r',
      version: 'v',
      value: { title: '確認', done: false, due: null },
    },
    settings,
    active,
  )
  const review = await reviewChoice(db, account)
  expect(review.links).toHaveLength(1)
  await commitChoice(db, review, target, active)
  expect(await db.taskLinks.get(id)).toBeDefined()
  await commitChoice(db, review, null, active)
  expect(await db.taskLinks.count()).toBe(0)
  expect(await db.tasks.get(id)).toBeDefined()
})
it('refuses to discard a new link under an old approval', async () => {
  const review = await reviewChoice(db, account)
  await commitIncoming(
    db,
    {
      selection: selected,
      kind: 'createLocal',
      remote: 'r',
      version: 'v',
      value: { title: '確認', done: false, due: null },
    },
    settings,
    active,
  )
  await expect(commitChoice(db, review, { account, list: 'other' }, active)).rejects.toThrow(TaskExpired)
  expect(await db.taskLinks.count()).toBe(1)
})
it('rejects a replacement or removal after a pending creation appeared', async () => {
  const review = await reviewChoice(db, account)
  const pending = { id: crypto.randomUUID(), local: 'local', revision: 1 }
  await db.taskSelections.update('google', { pending })
  for (const destination of [null, { account, list: 'other' }]) {
    await expect(commitChoice(db, review, destination, active)).rejects.toThrow(TaskExpired)
    expect(await db.taskSelections.get('google')).toEqual({ ...selected, pending })
  }
  expect((await reviewChoice(db, account)).unresolved).toBe(1)
})
it('rolls back after losing the page at the end of a replacement', async () => {
  const review = await reviewChoice(db, account)
  let checks = 0
  await expect(commitChoice(db, review, { account, list: 'next' }, () => ++checks < 4)).rejects.toThrow(TaskExpired)
  expect(await db.taskSelections.get('google')).toEqual(selected)
})
