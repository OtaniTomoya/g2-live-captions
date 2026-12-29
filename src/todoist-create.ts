import type { Settings } from './config'
import type { AppDB } from './db'
import type { Item } from './google-task-items'
import { reserveTaskCreation, resolveTaskCreation, type Selection } from './task-links'
import { taskObservation, validSharedTask } from './task-sync'
import { TaskExpired, type TaskRow } from './tasks'
import { todoistCurrent } from './todoist-account'
import { unsafeTodoist } from './todoist-observation'
import { todoistItems } from './todoist-projects'

type Source = Parameters<typeof todoistItems>[0]
export function todoistExclusion({ settings, token }: Source, row: TaskRow) {
  const value = taskObservation(row)
  if (typeof value === 'string' || value.done) return 'inactive'
  if (!validSharedTask(value, settings) || value.due?.startsWith('0000-')) return 'unsafe'
  const visible = value.title.replace(/[\s\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu, '')
  if (!visible || unsafeTodoist(visible, settings, token) || unsafeTodoist(value.title, settings, token))
    return 'unsafe'
  if (value.title.length > 1024) return 'length'
  if (value.title.includes('@') || /^\*\s/u.test(value.title)) return 'format'
}
export function canCreateTodoistTask(source: Source, row: TaskRow) {
  return !todoistExclusion(source, row)
}
async function settle(
  db: AppDB,
  target: Selection,
  id: string,
  settings: Settings,
  active: () => boolean,
  result: Parameters<typeof resolveTaskCreation>[3],
) {
  const selection = structuredClone(target)
  return db.transaction('rw', [db.todoistEpoch, db.taskSelections, db.taskLinks, db.tasks, db.deletion], async () => {
    if (
      selection.service !== 'todoist' ||
      settings.todoist?.generation !== selection.account ||
      !(await todoistCurrent(db, selection.account))
    )
      throw new TaskExpired()
    await resolveTaskCreation(db, selection, id, result, { settings, active })
  })
}
export function abandonTodoistCreation(
  db: AppDB,
  target: Selection,
  id: string,
  settings: Settings,
  active: () => boolean,
) {
  return settle(db, target, id, settings, active, 'abandon')
}
export function todoistCreation(db: AppDB, source: Source, target: Selection, title: string) {
  const { settings, account } = source
  const selection = structuredClone(target)
  const reader = todoistItems(source, selection, () => db.taskSelections.get('todoist'))
  const active = () => reader.active() && selection.service === 'todoist' && selection.account === account
  async function check() {
    if (!active() || !(await source.verifyTodoist(settings)) || !(await todoistCurrent(db, account)) || !active())
      throw new TaskExpired()
  }
  async function reconcile(id: string, item: Item) {
    const before = structuredClone(item)
    await check()
    if (
      before.value === 'deleted' ||
      before.value.done ||
      before.scheduled ||
      (await db.taskSelections.get('todoist'))?.pending?.id !== id
    )
      throw new TaskExpired()
    const latest = await reader.verify(before, true)
    if ('error' in latest || (await reader.personal()) !== title) throw new TaskExpired()
    await check()
    await settle(db, selection, id, settings, active, latest)
  }
  async function create(row: TaskRow) {
    const reviewed = structuredClone(row)
    const value = taskObservation(reviewed)
    if (typeof value === 'string' || !canCreateTodoistTask(source, reviewed)) throw new TaskExpired()
    await check()
    const attempt = await reserveTaskCreation(db, selection, reviewed, { settings, active })
    const result = await reader.create(title, async () => {
      await check()
      const payload = await attempt.take()
      if (!active() || payload.done || payload.title !== value.title || payload.due !== value.due)
        throw new TaskExpired()
      return payload
    })
    await reconcile(attempt.id, result)
  }
  return { create, reconcile }
}
