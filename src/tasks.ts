import { z } from 'zod'
import { type AppDB, correction } from './db'
import { protectTaskSource } from './retention'

export const categories = ['家庭', '仕事', '勉強', '健康', '個人'] as const
export const taskFields = z.object({
  title: correction,
  category: z.enum(categories),
  urgent: z.boolean(),
  due: z.iso.date().nullable(),
})
export type TaskFields = z.infer<typeof taskFields>
export type Status = 'open' | 'done' | 'dismissed' | 'dismissedDone'
export const statusText = { open: '未完了', done: '完了済み', dismissed: '対象外', dismissedDone: '対象外（完了済み）' }
export type TaskRow = TaskFields & {
  id: string
  dueNotice?: true
  phoneDay?: string
  lensDay?: string
  imported?: boolean
  createdAt: number
  revision: number
  status: Status
  sessionId?: string
  minuteId?: number
}
type Source = { minuteId: number; sessionId: string; revision: number }
export type Operation = 'done' | 'reopen' | 'dismiss' | 'restore'
const transitions: Record<Status, Partial<Record<Operation, Status>>> = {
  open: { done: 'done', dismiss: 'dismissed' },
  done: { reopen: 'open', dismiss: 'dismissedDone' },
  dismissed: { restore: 'open' },
  dismissedDone: { restore: 'done' },
}
export class TaskExpired extends Error {}
export type Result = 'expired' | 'changed' | 'invalid' | 'saved'
function write<T extends string = never>(
  db: AppDB,
  active: () => boolean,
  run: () => Promise<Result | T>,
): Promise<Result | T> {
  return db.transaction(
    'rw',
    [db.taskLinks, db.tasks, db.minutes, db.sessions, db.deletion, db.retention],
    async () => {
      const deleting = await db.deletion.get('all')
      if (!active()) return 'expired'
      if (deleting) return 'changed'
      const result = await run()
      if (!active()) throw new TaskExpired('expired')
      return result
    },
  )
}
async function original(db: AppDB, id: number, sessionId: string) {
  const row = await db.minutes.get(id)
  if (row?.kind !== 'todo' || row.sessionId !== sessionId) return
  const session = await db.sessions.get(sessionId)
  return session?.endedAt != null ? row : undefined
}
function insert(db: AppDB, fields: TaskFields & { dueNotice?: true }, status: Status, source?: Source) {
  return db.tasks.add({
    ...fields,
    id: crypto.randomUUID(),
    createdAt: Date.now(),
    status,
    revision: 1,
    ...(source ? { sessionId: source.sessionId, minuteId: source.minuteId } : {}),
  })
}
export function createSuggestedTask(db: AppDB, fields: TaskFields, active: () => boolean) {
  return write<'duplicate'>(db, active, async () => {
    const parsed = taskFields.safeParse(fields)
    if (!parsed.success) return 'invalid'
    const key = parsed.data.title.normalize('NFKC').toLowerCase()
    if (await db.tasks.filter((r) => r.status === 'open' && r.title.normalize('NFKC').toLowerCase() === key).first())
      return 'duplicate'
    await insert(db, { ...parsed.data, dueNotice: true }, 'open')
    return 'saved'
  })
}
export function createTask(db: AppDB, fields: TaskFields, active: () => boolean) {
  return write(db, active, async () => {
    const parsed = taskFields.safeParse(fields)
    if (!parsed.success) return 'invalid'
    await insert(db, parsed.data, 'open')
    return 'saved'
  })
}
export function changeAction(db: AppDB, source: Source, op: Operation | 'promote', active: () => boolean) {
  return write(db, active, async () => {
    const { minuteId, sessionId, revision } = source
    const row = await original(db, minuteId, sessionId)
    if (!row || (row.revision ?? 0) !== revision || (await db.tasks.where('minuteId').equals(minuteId).count()))
      return 'changed'
    const current = row.status ?? 'open'
    if (op === 'promote') {
      const fields = taskFields.safeParse({
        title: row.text
          .replace(/[\s\u0085]/gu, ' ')
          .replace(/[\p{Cc}\p{Bidi_Control}]/gu, '')
          .replace(/ +/gu, ' '),
        category: '個人',
        urgent: false,
        due: null,
      })
      if (!fields.success) return 'invalid'
      await insert(db, fields.data, current, source)
      if (current === 'open') await protectTaskSource(db, sessionId)
      await db.minutes.update(minuteId, { revision: revision + 1, status: undefined })
    } else {
      const status = transitions[current][op]
      if (!status) return 'changed'
      await db.minutes.update(minuteId, { revision: revision + 1, status })
    }
    return 'saved'
  })
}
export function changeTask(db: AppDB, expected: TaskRow, op: Operation | 'remove' | TaskFields, active: () => boolean) {
  return write(db, active, async () => {
    const row = await db.tasks.get(expected.id)
    if (
      !row ||
      row.revision !== expected.revision ||
      row.sessionId !== expected.sessionId ||
      row.minuteId !== expected.minuteId
    )
      return 'changed'
    const minute =
      row.minuteId !== undefined && row.sessionId ? await original(db, row.minuteId, row.sessionId) : undefined
    if (!minute && (row.minuteId !== undefined || row.sessionId !== undefined)) return 'changed'
    if (op === 'remove') {
      if (minute && row.minuteId !== undefined)
        await db.minutes.update(row.minuteId, { status: row.status, revision: (minute.revision ?? 0) + 1 })
      await db.taskLinks.delete(row.id)
      await db.tasks.delete(row.id)
    } else if (typeof op === 'string') {
      const status = transitions[row.status][op]
      if (!status) return 'changed'
      await db.tasks.update(row.id, { status, revision: row.revision + 1 })
      if (status === 'open' && row.sessionId) await protectTaskSource(db, row.sessionId)
    } else {
      const parsed = taskFields.safeParse(op)
      if (!parsed.success) return 'invalid'
      await db.tasks.update(row.id, { ...parsed.data, revision: row.revision + 1 })
    }
    return 'saved'
  })
}

export function compareTasks(a: TaskRow, b: TaskRow) {
  return Number(b.urgent) - Number(a.urgent) || (a.due ?? 'z').localeCompare(b.due ?? 'z') || b.createdAt - a.createdAt
}
