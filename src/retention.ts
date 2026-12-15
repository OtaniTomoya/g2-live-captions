import { z } from 'zod'
import { type AppDB, deleteSession } from './db'

export const periods = [0, 30, 90, 365] as const
const days = z.literal(periods)
const policy = z.object({
  id: z.literal('local'),
  days,
  revision: z.uuid(),
  checked: z.int().nonnegative(),
  pending: z.array(z.object({ id: z.string(), end: z.int().nonnegative(), since: z.int().nonnegative() })),
})
export type Retention = z.infer<typeof policy>
const day = 86400000
export const grace = 7 * day
export async function readPolicy(db: AppDB) {
  const row = await db.retention.get('local')
  return row === undefined ? undefined : policy.parse(row)
}

export async function eligible(db: AppDB, period: Retention['days'], now: number) {
  if (!period) return []
  const ended = await db.sessions
    .where('endedAt')
    .between(0, now - period * day, true, true)
    .toArray()
  const protectedIds = new Set(
    (
      await db.tasks
        .where('sessionId')
        .aboveOrEqual('')
        .filter((t) => t.status === 'open')
        .toArray()
    ).map((t) => t.sessionId),
  )
  return ended.filter(
    (s) => !protectedIds.has(s.id) && s.endedAt !== null && Number.isSafeInteger(s.endedAt) && s.endedAt >= s.startedAt,
  )
}

type Change = { days: Retention['days']; revision: string | undefined; active: () => boolean }
export async function reconcile(db: AppDB, change?: Change, clock = Date.now) {
  if (!change && !(await readPolicy(db))?.days) return
  const result = await db.transaction(
    'rw',
    [db.retention, db.deletion, db.sessions, db.tasks, db.segments, db.cues, db.minutes, db.recaps],
    async () => {
      if (await db.deletion.get('all')) throw new Error('deleting')
      const old = await readPolicy(db)
      if (change && (change.revision !== old?.revision || !change.active())) throw new Error('expired')
      if (!change && !old?.days) return
      const now = z.int().nonnegative().parse(clock())
      const period = days.parse(change?.days ?? old?.days)
      const reset = !!change || !old || now < old.checked || now - old.checked > grace
      const previous = new Map((reset ? [] : old.pending).map((p) => [p.id, p]))
      const pending: Retention['pending'] = []
      let added = 0,
        removed = 0
      for (const row of await eligible(db, period, now)) {
        if (row.endedAt === null) continue
        const item = previous.get(row.id)
        if (!item || item.end !== row.endedAt || item.since > now || item.since < item.end + period * day) {
          pending.push({ id: row.id, end: row.endedAt, since: now })
          added++
        } else if (now - item.since >= grace) {
          await deleteSession(db, row.id)
          removed++
        } else pending.push(item)
      }
      await db.retention.put({
        id: 'local',
        days: period,
        revision: change || !old ? crypto.randomUUID() : old.revision,
        checked: now,
        pending,
      })
      if (change && !change.active()) throw new Error('expired')
      return { added, removed }
    },
  )
  if (result && (result.added || result.removed))
    db.retentionChanges.dispatchEvent(new CustomEvent('change', { detail: result }))
}
