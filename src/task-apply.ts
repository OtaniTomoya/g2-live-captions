import Dexie from 'dexie'
import type { Settings } from './config'
import type { AppDB } from './db'
import { type SharedTask, taskObservation, validSharedTask } from './task-sync'
import { changeTask, TaskExpired, type TaskRow } from './tasks'

type Incoming =
  | { kind: 'createLocal'; value: SharedTask }
  | { kind: 'updateLocal'; expected: TaskRow; value: SharedTask }
  | { kind: 'deleteLocal'; expected: TaskRow }

export async function applyIncomingTask(db: AppDB, approved: Incoming, settings: Settings, active: () => boolean) {
  if (Dexie.currentTransaction?.db !== db) throw new TaskExpired()
  const change = structuredClone(approved)
  const current = () => !settings.privateMode && active()
  return db.transaction(
    'rw',
    [db.taskLinks, db.tasks, db.minutes, db.sessions, db.deletion, db.retention],
    async () => {
      const check = () => {
        if (!current()) throw new TaskExpired()
      }
      if (await db.deletion.get('all')) throw new TaskExpired()
      check()
      if (change.kind !== 'deleteLocal' && !validSharedTask(change.value, settings)) throw new TaskExpired()
      if (change.kind === 'createLocal') {
        const { title, due, done } = change.value
        const id = crypto.randomUUID()
        await db.tasks.add({
          id,
          title,
          due,
          status: done ? 'done' : 'open',
          category: '個人',
          urgent: false,
          revision: 1,
          createdAt: Date.now(),
          imported: true,
        })
        check()
        return id
      }
      const { expected } = change
      const row = await db.tasks.get(expected.id)
      const observed = taskObservation(row)
      if (
        !row ||
        row.title !== expected.title ||
        row.status !== expected.status ||
        row.due !== expected.due ||
        row.category !== expected.category ||
        row.urgent !== expected.urgent ||
        row.createdAt !== expected.createdAt ||
        row.imported !== expected.imported ||
        typeof observed === 'string' ||
        !validSharedTask(observed, settings)
      )
        throw new TaskExpired()
      const apply = async (op: Parameters<typeof changeTask>[2]) => {
        if ((await changeTask(db, expected, op, current)) !== 'saved') throw new TaskExpired()
      }
      if (change.kind === 'deleteLocal') await apply('remove')
      else {
        const { title, due, done } = change.value
        await apply({ title, due, urgent: row.urgent, category: row.category })
        if (
          done !== (row.status === 'done') &&
          (await changeTask(db, { ...expected, revision: row.revision + 1 }, done ? 'done' : 'reopen', current)) !==
            'saved'
        )
          throw new TaskExpired()
      }
      check()
      return row.id
    },
  )
}
