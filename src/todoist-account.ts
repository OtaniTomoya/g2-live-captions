import { z } from 'zod'
import type { AppDB } from './db'
import { selectTaskList } from './task-links'
import { TaskExpired } from './tasks'

export async function todoistCurrent(db: AppDB, generation: string) {
  return z.uuidv4().safeParse(generation).success && (await db.todoistEpoch.get('current'))?.revision === generation
}
export function replaceTodoist(db: AppDB, previous: string | null, next: string | null, active: () => boolean) {
  return db.transaction('rw', [db.todoistEpoch, db.taskSelections, db.taskLinks, db.deletion], async () => {
    if (
      !active() ||
      (await db.deletion.count()) ||
      ((await db.todoistEpoch.get('current'))?.revision ?? null) !== previous
    )
      throw new TaskExpired()
    if (next !== null && (previous !== null || !z.uuidv4().safeParse(next).success)) throw new TaskExpired()
    const selection = await db.taskSelections.get('todoist')
    if (selection) await selectTaskList(db, 'todoist', selection.generation, null, active)
    await db.todoistEpoch.put({ id: 'current', revision: next })
    if (!active()) throw new TaskExpired()
  })
}
export function selectTodoistProject(
  db: AppDB,
  previous: string | undefined,
  target: { account: string; list: string },
  active: () => boolean,
) {
  const selected = { ...target }
  return db.transaction('rw', [db.todoistEpoch, db.taskSelections, db.taskLinks, db.deletion], async () => {
    if (!(await todoistCurrent(db, selected.account))) throw new TaskExpired()
    return selectTaskList(db, 'todoist', previous, selected, active)
  })
}
