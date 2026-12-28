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
  entry: Pick<VoiceProfile, 'self' | 'name' | 'consentAt' | 'vector'>,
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
    settings.privateMode ||
    vector.length !== 256 ||
    !vector.every(Number.isFinite) ||
    Math.abs(Math.hypot(...vector) - 1) > 0.001
  )
    throw new Error()
  await db.transaction('rw', [db.modes, db.deletion, db.voices, db.voiceModel], async () => {
    if (!active() || !(await scopeCurrent(db, scope))) throw new Error()
    const profiles = await db.voices.where({ modeId }).toArray()
    if (expectedIds && (profiles.length !== expectedIds.size || profiles.some((p) => !expectedIds.has(p.id))))
      throw new Error()
    const old = profiles.find((v) => v.name === name)
    if (old?.id !== replace || (old && old.self !== entry.self)) throw new Error()
    if (old) await db.voices.delete(old.id)
    await db.voices.add({
      id: crypto.randomUUID(),
      modeId,
      name,
      vector,
      consentAt: entry.consentAt,
      self: entry.self,
      revision: voiceRevision,
    })
    if (!active()) throw new Error()
  })
}
