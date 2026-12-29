import { z } from 'zod'
import type { AppDB } from './db'
import { selectTaskList } from './task-links'
import { TaskExpired } from './tasks'

function taskAccount(service: 'caldav' | 'todoist') {
  const epoch = (db: AppDB) => (service === 'todoist' ? db.todoistEpoch : db.caldavEpoch)
  async function current(db: AppDB, generation: string) {
    return z.uuidv4().safeParse(generation).success && (await epoch(db).get('current'))?.revision === generation
  }
  function replace(db: AppDB, previous: string | null, next: string | null, active: () => boolean) {
    return db.transaction('rw', [epoch(db), db.taskSelections, db.taskLinks, db.deletion], async () => {
      if (
        !active() ||
        (service === 'caldav' && next === null ? await db.deletion.get('all') : await db.deletion.count()) ||
        ((await epoch(db).get('current'))?.revision ?? null) !== previous
      )
        throw new TaskExpired()
      if (next !== null && (previous !== null || !z.uuidv4().safeParse(next).success)) throw new TaskExpired()
      const selection = await db.taskSelections.get(service)
      if (selection) await selectTaskList(db, service, selection.generation, null, active, 'disconnect')
      await epoch(db).put({ id: 'current', revision: next })
      if (!active()) throw new TaskExpired()
    })
  }
  function select(
    db: AppDB,
    previous: string | undefined,
    target: { account: string; list: string },
    active: () => boolean,
  ) {
    const selected = { ...target }
    return db.transaction('rw', [epoch(db), db.taskSelections, db.taskLinks, db.deletion], async () => {
      if (!(await current(db, selected.account))) throw new TaskExpired()
      return selectTaskList(db, service, previous, selected, active)
    })
  }

  return { current, replace, select }
}
export const todoistAccount = taskAccount('todoist')
export const caldavAccount = taskAccount('caldav')
