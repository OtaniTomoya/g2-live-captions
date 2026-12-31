import { z } from 'zod'
import { validResetId } from './config'
import type { DashboardStorage } from './dashboard-storage'
import type { AppDB } from './db'

const core = { id: z.literal('current'), generation: z.uuid() }
const row = z.discriminatedUnion('state', [
  z.strictObject({
    ...core,
    state: z.literal('active'),
    origin: z.string(),
    tasks: z.boolean(),
    recap: z.boolean(),
    calendar: z.string().refine(validResetId).optional(),
  }),
  z.strictObject({ ...core, state: z.literal(['pending', 'off']) }),
])
export type DashboardPermission = z.infer<typeof row>
export async function readDashboard(db: AppDB) {
  const value = await db.dashboard.get('current')
  return value === undefined ? undefined : row.parse(value)
}
export async function allowDashboard(
  db: AppDB,
  expected: string | undefined,
  origin: string,
  tasks: boolean,
  recap: boolean,
  active: () => boolean,
) {
  if (!tasks && !recap) throw Error()
  const grant = { id: 'current', state: 'active', generation: crypto.randomUUID(), origin, tasks, recap } as const
  await db.transaction('rw', db.dashboard, db.deletion, async () => {
    const existing = await readDashboard(db)
    if (
      existing?.generation !== expected ||
      (existing && existing.state !== 'off') ||
      (await db.deletion.count()) ||
      !active()
    )
      throw Error()
    await db.dashboard.put(grant)
    if (!active()) throw Error()
  })
  return grant
}
export async function revokeDashboard(
  db: AppDB,
  native: DashboardStorage,
  expected: string,
  verify?: () => Promise<boolean>,
) {
  return resetDashboard(db, native, verify, undefined, expected)
}
// An initial publication uses the same generation for its pending and active states.
export async function retryPendingDashboard(
  db: AppDB,
  native: DashboardStorage,
  expected: string,
  startup?: { origin: string | undefined },
) {
  let superseded = false
  try {
    await revokeDashboard(db, native, expected, async () => {
      const value = await readDashboard(db)
      const changedSite = startup && value?.state === 'active' && value.origin !== startup.origin
      superseded = value?.generation !== expected || (value.state !== 'pending' && !changedSite)
      return !superseded
    })
  } catch (error) {
    if (!superseded) throw error
  }
}
export async function resetDashboard(
  db: AppDB,
  native: DashboardStorage,
  stillPending?: () => Promise<boolean>,
  persist?: () => Promise<void>,
  expected?: string,
  orphan = false,
) {
  const generation = crypto.randomUUID()
  await native.clear(
    async () => {
      if (stillPending && !(await stillPending())) return false
      await db.transaction('rw', db.dashboard, async () => {
        if (orphan) {
          const current = await readDashboard(db)
          if (current?.generation !== expected || (current && current.state !== 'off')) throw Error()
        } else if (expected !== undefined) {
          const current = await readDashboard(db)
          if (current?.generation !== expected || current.state === 'off') throw Error()
        }
        await db.dashboard.put({ id: 'current', generation, state: 'pending' })
      })
      return true
    },
    async () => {
      await persist?.()
      await db.transaction('rw', db.dashboard, async () => {
        const current = await readDashboard(db)
        if (current?.generation !== generation || current.state !== 'pending') throw Error()
        await db.dashboard.put({ id: 'current', generation: crypto.randomUUID(), state: 'off' })
      })
    },
    orphan,
  )
}

/** Run on startup including when a replacement build does not have a widget. */
export async function recoverDashboard(db: AppDB, native: DashboardStorage, origin: string | undefined) {
  const stored = await db.dashboard.get('current')
  const parsed = row.safeParse(stored)
  if (stored && !parsed.success) {
    await resetDashboard(db, native, async () => {
      const current = await db.dashboard.get('current')
      return !!current && !row.safeParse(current).success
    })
    return
  }
  const value = parsed.data
  if (value?.state === 'pending') return retryPendingDashboard(db, native, value.generation, { origin })
  if (value?.state === 'active' && value.origin !== origin) {
    await revokeDashboard(db, native, value.generation)
    return
  }
  if (!value || value.state === 'off') {
    await resetDashboard(db, native, undefined, undefined, value?.generation, true)
    return
  }
  await native.recover()
}
