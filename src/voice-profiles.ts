import { containsCredential, type Settings } from './config'
import { type AppDB, participantName, type VoiceProfile } from './db'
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
  entry: Pick<VoiceProfile, 'self' | 'name' | 'consentAt' | 'vector' | 'expiresAt'>,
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
    (entry.expiresAt !== undefined && (entry.self || !!replace || !voiceUsable(entry, Date.now()))) ||
    settings.privateMode ||
    vector.length !== 256 ||
    !vector.every(Number.isFinite) ||
    Math.abs(Math.hypot(...vector) - 1) > 0.001
  )
    throw new Error()
  await db.transaction('rw', [db.modes, db.deletion, db.voices, db.voiceModel, db.voiceClock], async () => {
    if (!active() || !(await scopeCurrent(db, scope))) throw new Error()
    const profiles = await db.voices.where({ modeId }).toArray()
    if (expectedIds && (profiles.length !== expectedIds.size || profiles.some((p) => !expectedIds.has(p.id))))
      throw new Error()
    const old = profiles.find((v) => v.name === name)
    if (old?.expiresAt !== undefined || old?.id !== replace || (old && old.self !== entry.self)) throw new Error()
    if (old) await db.voices.delete(old.id)
    if (entry.expiresAt !== undefined) {
      const clock = await db.voiceClock.get('clock')
      const now = Date.now()
      if (
        (!clock || !Number.isSafeInteger(clock.at) || clock.at > now) &&
        (await db.voices.orderBy('expiresAt').count())
      )
        throw new Error()
      await db.voiceClock.put({ id: 'clock', at: now })
    }
    await db.voices.add({
      ...(entry.expiresAt !== undefined && { expiresAt: entry.expiresAt }),
      id: crypto.randomUUID(),
      modeId,
      name,
      vector,
      consentAt: entry.consentAt,
      self: entry.self,
      revision: voiceRevision,
    })
    if (!active() || !voiceUsable(entry, Date.now())) throw new Error()
  })
}

export const voiceLifetime = 30 * 86400000
export function voiceUsable(row: Pick<VoiceProfile, 'consentAt' | 'expiresAt'>, now: number) {
  return (
    row.expiresAt === undefined ||
    (Number.isSafeInteger(row.consentAt) &&
      row.expiresAt === row.consentAt + voiceLifetime &&
      row.consentAt <= now &&
      now < row.expiresAt)
  )
}

// Block reuse synchronously, including while deletion is pending or fails.
const revoked = new WeakMap<AppDB, Set<string>>()
export function voiceRevoked(db: AppDB, id: string) {
  return revoked.get(db)?.has(id) ?? false
}
export function revokeVoices(db: AppDB, rows: VoiceProfile[]) {
  const ids = revoked.get(db) ?? new Set<string>()
  for (const row of rows) ids.add(row.id)
  revoked.set(db, ids)
  return purgeVoices(db)
}

// Synchronize the clock separately. Rewriting an observed voice stops live estimates.
export async function purgeVoices(db: AppDB, at?: number) {
  const removed = await db.transaction('rw', db.voices, db.voiceClock, async () => {
    const rows = await db.voices.orderBy('expiresAt').toArray()
    const clock = await db.voiceClock.get('clock')
    const now = at ?? Date.now()
    const remove = rows.filter(
      (row) =>
        voiceRevoked(db, row.id) ||
        !voiceUsable(row, now) ||
        !clock ||
        !Number.isSafeInteger(clock.at) ||
        clock.at > now,
    )
    if (remove.length) {
      const ids = revoked.get(db) ?? new Set<string>()
      revoked.set(db, ids)
      for (const row of remove) ids.add(row.id)
      await db.voices.bulkDelete(remove.map((row) => row.id))
    }
    if (rows.length > remove.length) await db.voiceClock.put({ id: 'clock', at: now })
    else if (clock) await db.voiceClock.clear()
    return remove
  })
  for (const row of removed) revoked.get(db)?.delete(row.id)
}
