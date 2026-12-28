import { z } from 'zod'
import { OneDriveRenewalError, oneDriveClient } from './calendar-connection'
import { type Settings, validResetId } from './config'
import type { AppDB } from './db'
import { deliverOneDrive } from './onedrive-delivery'
import { oneDriveReport } from './onedrive-word'
import type { AppStore } from './ui/store'

export const oneDriveRecord = z.strictObject({
  id: z.uuidv4(),
  marker: z.uuidv4(),
  generation: z.string().refine(validResetId),
  state: z.enum(['unknown', 'saved', 'cancelled', 'access', 'rate', 'unsafe', 'unavailable']),
})
export type OneDriveRecord = z.infer<typeof oneDriveRecord>
export const closedAttempt = (previous?: OneDriveRecord) => previous?.state === 'unknown' || previous?.state === 'saved'
type Owner = { settings: Settings; signal: AbortSignal; active: () => boolean }
const tables = (db: AppDB) => [db.sessions, db.recaps, db.segments, db.deletion]
async function read(db: AppDB, id: string, { settings, signal, active }: Owner) {
  if (!settings.onedrive || settings.privateMode || signal.aborted || !active() || (await db.deletion.count())) return
  const session = await db.sessions.get(id)
  const recap = await db.recaps.get(id)
  if (!session || !recap || recap.count > 5000) return
  const rows = await db.segments.where('sessionId').equals(id).limit(5001).toArray()
  const source: Parameters<typeof oneDriveReport> = [settings, session, recap, rows]
  const report = oneDriveReport(...source)
  if (!report || signal.aborted || !active()) return
  return {
    source,
    preview: {
      id,
      report,
      generation: settings.onedrive.generation,
      recap: recap.generation,
      revision: recap.revision,
      previous: oneDriveRecord.optional().parse(session.oneDriveDocument),
    },
  }
}
export function previewOneDrive(db: AppDB, id: string, owner: Owner) {
  return db.transaction('r', tables(db), async () => (await read(db, id, owner))?.preview)
}
export type OneDrivePreview = NonNullable<Awaited<ReturnType<typeof previewOneDrive>>>
export async function saveOneDrive(store: ReturnType<AppStore['forScreens']>, preview: OneDrivePreview, owner: Owner) {
  const { settings, signal, active } = owner
  const { id, previous, generation } = preview
  const { db } = store
  const same = (value: unknown) => JSON.stringify(value) === JSON.stringify(preview)
  if (closedAttempt(previous) || !same(await previewOneDrive(db, id, owner)) || !active() || signal.aborted)
    return 'changed'
  const client = oneDriveClient(store)
  let token: string
  try {
    token = await client.token(signal)
  } catch (error) {
    return error instanceof OneDriveRenewalError ? error.reason : ('access' as const)
  }
  const valid = () => !signal.aborted && active() && client.validAccess(token)
  const reserved = await db.transaction('rw', tables(db), async () => {
    const current = await read(db, id, owner)
    if (!current || !valid() || !same(current.preview)) return
    const attempt: OneDriveRecord = {
      id: crypto.randomUUID(),
      marker: previous?.marker ?? crypto.randomUUID(),
      generation,
      state: 'unknown',
    }
    if (await db.sessions.update(id, { oneDriveDocument: attempt })) return { attempt, source: current.source }
  })
  if (!reserved) return 'changed'
  const { attempt, source } = reserved
  const expected = JSON.stringify({ ...preview, previous: attempt })
  const approved = async () => JSON.stringify(await previewOneDrive(db, id, owner)) === expected
  const state = await deliverOneDrive({
    approved,
    marker: attempt.marker,
    source,
    token,
    signal,
    active: valid,
    current: async () =>
      !!settings.onedrive && (await store.verifyCalendar(settings.onedrive, 'onedrive')) && valid() && approved(),
  })
  if (state === 'access' && valid()) client.rejectAccess()
  return db.transaction('rw', db.sessions, async () => {
    if ((await db.sessions.get(id))?.oneDriveDocument?.id !== attempt.id) return 'unknown' as const
    await db.sessions.update(id, { oneDriveDocument: { ...attempt, state } })
    return state
  })
}
