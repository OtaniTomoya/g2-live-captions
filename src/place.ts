import type { AppLocation } from '@evenrealities/even_hub_sdk'
import { z } from 'zod'
import { type AppDB, participantName } from './db'

export type Place = { sessionId: string; version: string } & (
  | { kind: 'area'; latitude: number; longitude: number }
  | { kind: 'label'; label: string }
  | { kind: 'unavailable' }
)
export const placeTimeout = 8000
export type Locate = () => Promise<AppLocation | null>

export async function consent(db: AppDB) {
  const id = (await db.placeConsent.get('location'))?.generation
  return z.uuid().safeParse(id).data
}

export async function configurePlaces(
  db: AppDB,
  action: 'enable' | 'disable' | 'clear' | 'clearAndStop',
  active: () => boolean,
) {
  await db.transaction('rw', db.placeConsent, db.places, db.deletion, async () => {
    if (!active() || (await db.deletion.get('all'))) throw new Error('expired')
    if (action === 'clear' || action === 'clearAndStop') await db.places.clear()
    if (action === 'enable' || (action === 'clear' && (await consent(db)))) {
      await db.placeConsent.put({ id: 'location', generation: crypto.randomUUID() })
    } else await db.placeConsent.clear()
    if (!active()) throw new Error('expired')
  })
}

export async function editPlace(
  db: AppDB,
  sessionId: string,
  before: string | undefined,
  draft: string,
  active: () => boolean,
) {
  const label = draft.trim() ? participantName.parse(draft) : ''
  return db.transaction('rw', db.sessions, db.places, db.deletion, async () => {
    const row = await db.sessions.get(sessionId)
    if (
      !row ||
      row.endedAt === null ||
      (await db.deletion.get('all')) ||
      !active() ||
      (await db.places.get(sessionId))?.version !== before
    )
      return false
    if (label) await db.places.put({ sessionId, version: crypto.randomUUID(), kind: 'label', label })
    else await db.places.delete(sessionId)
    if (!active()) throw new Error('expired')
    return true
  })
}

const coordinates = z.object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) })
const rounded = (n: number) => Number(n.toFixed(1))
async function area(locate: Locate, signal: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let finish = () => {}
  const expired = new Promise<null>((resolve) => {
    finish = () => resolve(null)
    timer = setTimeout(finish, placeTimeout)
    signal.addEventListener('abort', finish, { once: true })
  })
  const start = Date.now()
  const monotonic = performance.now()
  try {
    const value = await Promise.race([expired, locate()])
    const elapsed = Math.max(Date.now() - start, performance.now() - monotonic)
    const fix = coordinates.safeParse(value).data
    if (fix && elapsed >= 0 && elapsed < placeTimeout)
      return { kind: 'area' as const, latitude: rounded(fix.latitude), longitude: rounded(fix.longitude) }
  } catch {
    // Do not surface native errors or raw coordinates.
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', finish)
  }
  return { kind: 'unavailable' as const }
}

export async function capturePlace(
  db: AppDB,
  sessionId: string,
  generation: string,
  locate: Locate,
  signal: AbortSignal,
  current: () => boolean,
) {
  const valid = () => !signal.aborted && current()
  if ((await db.deletion.get('all')) || (await consent(db)) !== generation || !valid()) return
  const place = await area(locate, signal)
  if (!valid()) return
  await db.transaction('rw', db.sessions, db.places, db.placeConsent, db.deletion, async () => {
    const row = await db.sessions.get(sessionId)
    if (
      !row ||
      row.endedAt !== null ||
      (await db.deletion.get('all')) ||
      (await consent(db)) !== generation ||
      !valid()
    )
      return
    await db.places.add({ sessionId, version: crypto.randomUUID(), ...place })
    if (!valid()) throw new Error('expired')
  })
}
