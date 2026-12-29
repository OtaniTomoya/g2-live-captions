import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { AppDB, deleteAllData } from '../src/db'
import { caldavAccount } from '../src/personal-task-account'
import { commitChoice, reviewChoice } from '../src/task-choice'
import { commitIncoming, type Selection, selectTaskList } from '../src/task-links'
import { TaskExpired } from '../src/tasks'

const { current: caldavCurrent, replace: replaceCaldav, select: selectCaldavProject } = caldavAccount

const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
let db: AppDB
let selected: Selection
const active = () => true
const account = crypto.randomUUID()
const target = { account, list: 'inbox' }
beforeEach(async () => {
  db = new AppDB(crypto.randomUUID())
  await replaceCaldav(db, null, account, active)
  selected = (await selectCaldavProject(db, undefined, target, active))!
})
afterEach(async () => {
  await db.delete()
})
it('disconnects Caldav without deleting tasks or another selection', async () => {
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
  await replaceCaldav(db, account, null, active)
  expect(await db.taskLinks.count()).toBe(0)
  expect(await db.tasks.get(id)).toBeDefined()
  expect(await db.taskSelections.toArray()).toEqual([other])
  expect(await caldavCurrent(db, account)).toBe(false)
  await expect(selectCaldavProject(db, undefined, target, active)).rejects.toThrow(TaskExpired)
})
it('blocks a late disconnect or selection against the new account', async () => {
  const next = crypto.randomUUID()
  await replaceCaldav(db, account, null, active)
  await replaceCaldav(db, null, next, active)
  const chosen = await selectCaldavProject(db, undefined, { ...target, account: next }, active)
  await expect(replaceCaldav(db, account, null, active)).rejects.toThrow(TaskExpired)
  await expect(selectCaldavProject(db, chosen!.generation, target, active)).rejects.toThrow(TaskExpired)
  expect(await db.taskSelections.get('caldav')).toEqual(chosen)
})
it('rolls back invalidation if the screen expires', async () => {
  let calls = 0
  await expect(replaceCaldav(db, account, null, () => ++calls < 4)).rejects.toThrow(TaskExpired)
  expect(await db.taskSelections.get('caldav')).toEqual(selected)
  expect(await caldavCurrent(db, account)).toBe(true)
})
it('invalidates on full deletion', async () => {
  await deleteAllData(db)
  expect(await caldavCurrent(db, account)).toBe(false)
})

it('never lets an interrupted activation overwrite another owner', async () => {
  await replaceCaldav(db, account, null, active)
  const first = crypto.randomUUID(),
    second = crypto.randomUUID()
  const attempts = await Promise.allSettled([first, second].map((next) => replaceCaldav(db, null, next, active)))
  expect(attempts.filter((a) => a.status === 'fulfilled')).toHaveLength(1)
  const winner = attempts[0]?.status === 'fulfilled' ? first : second
  expect(await caldavCurrent(db, winner)).toBe(true)
  await expect(replaceCaldav(db, winner, crypto.randomUUID(), active)).rejects.toThrow(TaskExpired)
})
it('blocks a reviewed list removal if privacy cleanup starts before commit', async () => {
  const review = await reviewChoice(db, account, 'caldav')
  await db.deletion.put({ scope: 'privacy', id: crypto.randomUUID() })
  await expect(commitChoice(db, review, null, active)).rejects.toThrow(TaskExpired)
  expect(await db.taskSelections.get('caldav')).toEqual(selected)
  expect(await caldavCurrent(db, account)).toBe(true)
})
