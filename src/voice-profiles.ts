import { containsCredential, type Settings } from './config'
import { type AppDB, participantName, type VoiceClock, type VoiceProfile } from './db'
import { voiceRevision } from './stt/model'

export type VoiceScope = { modeId: string; modeName: string; generation: string }
export async function scopeCurrent(db: AppDB, scope: VoiceScope) {
  const model = await db.voiceModel.get('state')
  return (
    !!scope.generation &&
    model?.revision === voiceRevision &&
    model.generation === scope.generation &&
    (await db.modes.get(scope.modeId))?.name === scope.modeName &&
    !(await db.deletion.get('all'))
  )
}
export function voiceName(name: string, settings: Settings) {
  const value = participantName.safeParse(name).data
  return value && value !== '自分' && !containsCredential(value, settings) ? value : ''
}
export async function saveVoice(
  db: AppDB,
  scope: VoiceScope,
  entry: Pick<VoiceProfile, 'self' | 'name' | 'consentAt' | 'vector' | 'expiresAt'> & { consentTick?: number },
  settings: Settings,
  active: () => boolean,
  replace?: string,
  expectedIds?: ReadonlySet<string>,
) {
  const { modeId } = scope
  const name = entry.self ? '自分' : voiceName(entry.name, settings)
  const { vector } = entry
  if (
    !name ||
    (entry.expiresAt !== undefined && (entry.self || !!replace)) ||
    settings.privateMode ||
    vector.length !== 256 ||
    !vector.every(Number.isFinite) ||
    Math.abs(Math.hypot(...vector) - 1) > 0.001
  )
    throw new Error()
  let rewound = false
  const saved = await db
    .transaction('rw', [db.modes, db.deletion, db.voices, db.voiceModel, db.voiceClock], async () => {
      if (!active() || !(await scopeCurrent(db, scope))) throw new Error()
      const profiles = await db.voices.where({ modeId }).toArray()
      if (expectedIds && (profiles.length !== expectedIds.size || profiles.some((p) => !expectedIds.has(p.id))))
        throw new Error()
      const old = profiles.find((v) => v.name === name)
      if (old?.expiresAt !== undefined || old?.id !== replace || (old && old.self !== entry.self)) throw new Error()
      if (old) await db.voices.delete(old.id)
      let elapsedDeadline: number | undefined
      let checkedAt: number | undefined
      let prior: string[] = []
      if (entry.expiresAt !== undefined) {
        const clock = await db.voiceClock.get('clock')
        const now = Date.now()
        checkedAt = now
        prior = await db.voices.orderBy('expiresAt').primaryKeys()
        const existing = prior.length
        if (existing && !validVoiceClock(clock, now)) {
          // Temporary enrollment never replaces a row. Commit only the invalidation
          // in this transaction and report the refusal after it succeeds.
          await checkVoices(db, now)
          return false
        }
        if (!voiceUsable(entry, now)) throw new Error()
        const next = advanceVoiceClock(existing ? clock : undefined, now)
        // Count only time spent since this person's consent. Earlier clock
        // stalls belong to the older registrations.
        const spent = Math.max(now - entry.consentAt, next.tick - (entry.consentTick ?? next.tick))
        elapsedDeadline = next.logical + (voiceLifetime - spent)
        if (!Number.isFinite(elapsedDeadline) || spent >= voiceLifetime || now < entry.consentAt) throw new Error()
        await db.voiceClock.put(next)
      }
      await db.voices.add({
        ...(entry.expiresAt !== undefined &&
          elapsedDeadline !== undefined && { expiresAt: entry.expiresAt, elapsedDeadline }),
        id: crypto.randomUUID(),
        modeId,
        name,
        vector,
        consentAt: entry.consentAt,
        self: entry.self,
        revision: voiceRevision,
      })
      const finished = Date.now()
      if (checkedAt !== undefined && finished < checkedAt) {
        // Abort the new row. Block only the previous temporary IDs while
        // the independent clock checkpoint waits for this rollback.
        markRevoked(db, prior)
        rewound = true
        throw new Error()
      }
      if (!active() || !voiceUsable(entry, finished)) throw new Error()
      return true
    })
    .catch(async (error) => {
      if (rewound) await checkVoices(db)
      throw error
    })
  if (!saved) throw new Error()
}

export const voiceLifetime = 30 * 86400000
export function voiceUsable(
  row: Pick<VoiceProfile, 'consentAt' | 'expiresAt' | 'elapsedDeadline'>,
  now: number,
  logical = now,
) {
  return (
    row.expiresAt === undefined ||
    (Number.isSafeInteger(row.consentAt) &&
      row.expiresAt === row.consentAt + voiceLifetime &&
      row.consentAt <= now &&
      now < row.expiresAt &&
      logical < (row.elapsedDeadline ?? row.expiresAt))
  )
}

// Block reuse synchronously, including while deletion is pending or fails.
const revoked = new WeakMap<AppDB, Set<string>>()
export function voiceRevoked(db: AppDB, id: string) {
  return revoked.get(db)?.has(id) ?? false
}
function markRevoked(db: AppDB, keys: string[]) {
  const ids = revoked.get(db) ?? new Set<string>()
  for (const key of keys) ids.add(key)
  revoked.set(db, ids)
}
export function revokeVoices(db: AppDB, rows: VoiceProfile[]) {
  markRevoked(
    db,
    rows.map((row) => row.id),
  )
  return purgeVoices(db)
}

// Carry elapsed time across restarts of matching. Across a page reload only the
// persisted lower bound and the change in wall time are available.
export function advanceVoiceClock(clock: VoiceClock | undefined, at = Date.now()) {
  const tick = performance.now()
  const origin = performance.timeOrigin
  const delta = clock?.origin === origin && clock?.tick !== undefined ? tick - clock.tick : at - (clock?.at ?? at)
  const logical = Math.max(at, (clock?.logical ?? clock?.at ?? at) + Math.max(0, delta))
  return { id: 'clock' as const, at, logical, tick, origin, invalid: clock?.invalid ?? [] }
}

export function validVoiceClock(clock: VoiceClock | undefined, now: number) {
  return (
    !!clock &&
    Number.isSafeInteger(clock.at) &&
    clock.at <= now &&
    (clock.logical === undefined ||
      (Number.isFinite(clock.logical) &&
        clock.logical >= clock.at &&
        Number.isFinite(clock.tick) &&
        Number.isFinite(clock.origin)))
  )
}

// Commit the clock and invalidations first. A failed deletion must not revive
// registrations after reopening the database. Voice IDs are never reused.
export function checkVoices(db: AppDB, at?: number) {
  return db.transaction('rw', db.voices, db.voiceClock, async () => {
    const rows = await db.voices.orderBy('expiresAt').toArray()
    const previous = await db.voiceClock.get('clock')
    if (!rows.length) {
      if (previous) await db.voiceClock.clear()
      return undefined
    }
    const next = advanceVoiceClock(previous, at)
    const invalid = new Set(next.invalid)
    const remove = rows.filter(
      (row) =>
        voiceRevoked(db, row.id) ||
        invalid.has(row.id) ||
        !validVoiceClock(previous, next.at) ||
        !voiceUsable(row, next.at, next.logical),
    )
    const ids = revoked.get(db) ?? new Set<string>()
    revoked.set(db, ids)
    for (const row of remove) ids.add(row.id)
    next.invalid = remove.map((row) => row.id)
    await db.voiceClock.put(next)
    return { clock: next, ids: new Set(rows.map((row) => row.id)) }
  })
}

export async function purgeVoices(db: AppDB, at?: number) {
  const checked = await checkVoices(db, at)
  if (!checked) return
  const removed = checked.clock.invalid
  if (removed.length) {
    await db.voices.bulkDelete(removed)
    for (const id of removed) revoked.get(db)?.delete(id)
  }
  return checked
}
