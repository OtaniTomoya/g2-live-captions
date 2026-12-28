import { z } from 'zod'
import { driveClient } from './calendar-connection'
import { type Settings, validResetId } from './config'
import type { AppDB } from './db'
import { deliverDrive, driveReceipt } from './drive-delivery'
import { driveOutline } from './drive-doc'
import type { AppStore } from './ui/store'

const record = z.strictObject({
  started: z.int().nonnegative(),
  id: z.uuidv4(),
  marker: z.uuidv4(),
  generation: z.string().refine(validResetId),
  state: z.enum(['unknown', 'accepted', 'unverified', 'cancelled', 'access', 'rate', 'conflict', 'unavailable']),
  receipt: driveReceipt.optional(),
  notCreated: z.literal(true).optional(),
})
export type DriveRecord = z.infer<typeof record>
type Owner = { settings: Settings; active: () => boolean; signal: AbortSignal }
function tables(db: AppDB) {
  return [db.sessions, db.recaps, db.segments, db.deletion]
}
async function read(db: AppDB, id: string, { settings, active, signal }: Owner) {
  if (!active() || signal.aborted || settings.privateMode || !settings.drive || (await db.deletion.count())) return
  const session = await db.sessions.get(id)
  const recap = await db.recaps.get(id)
  if (!session || !recap || recap.count > 5000) return
  const rows = await db.segments.where('sessionId').equals(id).limit(5001).toArray()
  const outline = driveOutline(settings, session, recap, rows)
  if (!outline || !active() || signal.aborted) return
  return {
    id,
    outline,
    generation: settings.drive.generation,
    recap: recap.generation,
    revision: recap.revision,
    previous: record.optional().parse(session.driveDocument),
  }
}
export type DrivePreview = NonNullable<Awaited<ReturnType<typeof read>>>
export function previewDrive(db: AppDB, id: string, owner: Owner) {
  return db.transaction('r', tables(db), () => read(db, id, owner))
}
export function drivePending(previous?: DriveRecord, now = Date.now()) {
  return previous?.state === 'unknown' && now < previous.started + 60000
}
export function driveAction(previous?: DriveRecord) {
  if (previous?.receipt) return { kind: 'update' as const, previous: previous.receipt }
  return { kind: previous && !previous.notCreated ? ('recover' as const) : ('create' as const) }
}
export async function saveDrive(store: ReturnType<AppStore['forScreens']>, preview: DrivePreview, owner: Owner) {
  const { settings, signal, active } = owner
  const { id, previous, generation, outline } = preview
  const { db } = store
  if (!settings.drive || !active() || signal.aborted) return 'changed'
  // Another screen may have reserved this conversation since the preview opened.
  const latest = await db.sessions.get(id)
  if (!latest || !active() || signal.aborted) return 'changed'
  if (drivePending(latest.driveDocument)) return 'pending'
  if (latest.driveDocument?.id !== previous?.id) return 'changed'
  const client = driveClient(store)
  const token = await client.token(signal).catch(() => undefined)
  if (!token) return 'access'
  const valid = () => active() && !signal.aborted && client.validAccess(token)
  if (!valid()) return 'changed'
  const reserved = await db.transaction('rw', tables(db), async () => {
    const now = await read(db, id, owner)
    if (!valid() || JSON.stringify(now) !== JSON.stringify(preview)) return
    const started = Date.now()
    if (drivePending(previous, started)) return 'pending' as const
    const attempt: DriveRecord = {
      id: crypto.randomUUID(),
      marker: previous?.marker ?? crypto.randomUUID(),
      generation: previous && !previous.notCreated ? previous.generation : generation,
      started,
      state: 'unknown',
      ...(previous?.receipt ? { receipt: previous.receipt } : {}),
    }
    if (await db.sessions.update(id, { driveDocument: attempt })) return attempt
  })
  if (!reserved) return 'changed'
  if (reserved === 'pending') return reserved
  const live = () => valid() && Date.now() >= reserved.started && Date.now() < reserved.started + 60000
  const expected = JSON.stringify({ ...preview, previous: record.parse(reserved) })
  const result = await deliverDrive({
    database: db.name,
    marker: reserved.marker,
    action: driveAction(previous),
    outline,
    settings,
    token,
    signal,
    active: live,
    current: async () => {
      if (!settings.drive || !(await store.verifyCalendar(settings.drive, 'drive')) || !live()) return false
      return JSON.stringify(await previewDrive(db, id, owner)) === expected
    },
  })
  if (!result.ok && result.reason === 'access' && valid()) client.rejectAccess()
  const saved: DriveRecord = result.ok
    ? { ...reserved, generation, state: result.unverified ? 'unverified' : 'accepted', receipt: result.receipt }
    : { ...reserved, state: result.reason, ...(result.notCreated ? { notCreated: true } : {}) }
  return db.transaction('rw', db.sessions, async () => {
    if ((await db.sessions.get(id))?.driveDocument?.id !== reserved.id) return 'unknown' as const
    await db.sessions.update(id, { driveDocument: saved })
    return saved.state
  })
}
