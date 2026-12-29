import { z } from 'zod'
import { type AppDB, deleteSession } from './db'

export const periods = [0, 30, 90, 365] as const
const days = z.literal(periods)
const policy = z.object({
  id: z.literal('local'),
  days,
  revision: z.uuid(),
  checked: z.int().nonnegative(),
  pending: z.array(
    z.object({
      id: z.string(),
      end: z.int().nonnegative(),
      since: z.int().nonnegative(),
      extended: z.literal(true).optional(),
    }),
  ),
})
export type Retention = z.infer<typeof policy>
const day = 86400000
export const grace = 7 * day
export async function readPolicy(db: AppDB) {
  const row = await db.retention.get('local')
  return row === undefined ? undefined : policy.parse(row)
}

export async function resetInvalidPolicy(db: AppDB, active: () => boolean) {
  return db.transaction('rw', db.deletion, db.retention, async () => {
    if (!active() || (await db.deletion.get('all'))) throw new Error('expired')
    const current = await db.retention.get('local')
    if (current === undefined || policy.safeParse(current).success) return false
    await db.retention.delete('local')
    if (!active()) throw new Error('expired')
    return true
  })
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
    (s) =>
      !protectedIds.has(s.id) &&
      s.endedAt !== null &&
      Number.isSafeInteger(s.endedAt) &&
      Number.isSafeInteger(s.startedAt) &&
      s.startedAt <= now - period * day,
  )
}

type Change = { days: Retention['days']; revision: string | undefined; active: () => boolean }
export async function reconcile(db: AppDB, change?: Change, clock = Date.now) {
  if (!change && !(await readPolicy(db))?.days) return
  const result = await db.transaction(
    'rw',
    [
      db.retention,
      db.deletion,
      db.sessions,
      db.tasks,
      db.taskLinks,
      db.segments,
      db.cues,
      db.minutes,
      db.recaps,
      db.places,
      db.meetings,
      db.audioInfo,
      db.audioChunks,
      db.recordingLinks,
      db.recordingRemovals,
      db.folders,
      db.overviews,
    ],
    async () => {
      if (await db.deletion.get('all')) throw new Error('deleting')
      const old = await readPolicy(db)
      if (change && (change.revision !== old?.revision || !change.active())) throw new Error('expired')
      if (!change && !old?.days) return
      if (change?.days === 0) {
        await db.retention.delete('local')
        if (!change.active()) throw new Error('expired')
        return { added: 0, removed: 0 }
      }
      const now = z.int().nonnegative().parse(clock())
      const period = days.parse(change?.days ?? old?.days)
      const reset = !!change || !old
      const previous = new Map((reset ? [] : old.pending).map((p) => [p.id, p]))
      const pending: Retention['pending'] = []
      let added = 0,
        removed = 0
      const held = (id: string) => Array.from(db.retentionHolds.values()).includes(id)
      const deleting: string[] = []
      for (const row of await eligible(db, period, now)) {
        if (row.endedAt === null) continue
        const item = previous.get(row.id)
        if (
          !item ||
          item.end !== row.endedAt ||
          item.since > now ||
          item.since < Math.max(item.end, row.startedAt) + period * day
        ) {
          pending.push({ id: row.id, end: row.endedAt, since: now })
          added++
        } else if (
          !item.extended &&
          old &&
          now - item.since >= grace &&
          (now < old.checked || now - old.checked > day)
        ) {
          pending.push({ ...item, since: now, extended: true })
          added++
        } else if (now - item.since >= grace && !held(row.id)) {
          deleting.push(row.id)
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
      if (deleting.some(held) || (change && !change.active())) throw new Error('expired')
      return { added, removed }
    },
  )
  if (!change && result && (result.added || result.removed))
    db.retentionChanges.dispatchEvent(new CustomEvent('change', { detail: result }))
  return result
}

export async function protectTaskSource(db: AppDB, id: string) {
  const saved = await readPolicy(db)
  if (saved?.pending.some((p) => p.id === id))
    await db.retention.update('local', { pending: saved.pending.filter((p) => p.id !== id) })
}
