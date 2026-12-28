import { zipSync } from 'fflate'
import { z } from 'zod'
import { backupCredential } from './backup-credential'
import { containsStoredKey, type Settings } from './config'
import type { AppDB } from './db'
import { addDocument } from './files'
import { hindsightSpeech } from './hindsight'

const note = z.strictObject({
  id: z.uuidv4(),
  sessionId: z.string().min(1).max(128),
  created: z.int().nonnegative().max(8640000000000000),
  speech: z.string().min(1).max(32000),
  incomplete: z.boolean(),
})
export type VaultNote = z.infer<typeof note>
type Owner = { settings: Settings; active: () => boolean }
const limit = 100
const allowed = ({ settings, active }: Owner) => !settings.privateMode && active()
const tables = (db: AppDB) => [db.vault, db.sessions, db.segments, db.modes, db.deletion]
const filename = (row: VaultNote) => 'G2-' + row.id + '.md'
export function vaultMarkdown(row: VaultNote, settings: Settings) {
  if (
    settings.privateMode ||
    !note.safeParse(row).success ||
    containsStoredKey(filename(row), settings) ||
    backupCredential(row.speech, settings)
  )
    return
  const text = row.speech.replace(/\r\n?/gu, '\n')
  if (/[\p{Bidi_Control}\p{Cs}\p{Cc}\p{Zl}\p{Zp}]/u.test(text.replaceAll('\n', ''))) return
  // A longer delimiter keeps even spoken Markdown inside one literal code block.
  let width = 3
  for (const match of text.matchAll(/`+/g)) width = Math.max(width, match[0].length + 1)
  if (width > 128) return
  const fence = '`'.repeat(width)
  const title = '# 会話の文字起こし\n\n' + new Date(row.created).toISOString() + '\n\n'
  const body =
    title + (row.incomplete ? '一部の音声が抜けています。\n\n' : '') + fence + '\n' + text + '\n' + fence + '\n'
  if (!containsStoredKey(body, settings)) return body
}
async function read(db: AppDB, id: string, owner: Owner) {
  if (!allowed(owner) || (await db.deletion.count())) return
  if (await db.vault.where('sessionId').equals(id).count()) return 'duplicate' as const
  const session = await db.sessions.get(id)
  if (!session || session.saveIncomplete || session.mergeId) return
  const mode = await db.modes.get(session.modeId)
  const rows = await db.segments.where('sessionId').equals(id).limit(5001).toArray()
  const speech = hindsightSpeech(session, mode, rows, owner.settings)
  if (!speech || !allowed(owner)) return
  return {
    sessionId: id,
    mode: session.modeId,
    revision: session.transcriptRevision ?? 0,
    speech: speech.content,
    created: session.startedAt,
    incomplete: session.gaps.length > 0,
  }
}
export type VaultPreview = Exclude<Awaited<ReturnType<typeof read>>, undefined | 'duplicate'>
export function previewVault(db: AppDB, id: string, owner: Owner) {
  return db.transaction('r', tables(db), () => read(db, id, owner))
}
export function saveVault(db: AppDB, preview: VaultPreview, owner: Owner) {
  return db.transaction('rw', tables(db), async () => {
    const current = await read(db, preview.sessionId, owner)
    if (current === 'duplicate') return current
    if (!current || JSON.stringify(preview) !== JSON.stringify(current)) return 'changed' as const
    if ((await db.vault.count()) >= limit) return 'full' as const
    const { sessionId, speech, created, incomplete } = current
    const row = { id: crypto.randomUUID(), sessionId, speech, created, incomplete }
    if (!allowed(owner) || !vaultMarkdown(row, owner.settings)) return 'invalid' as const
    await db.vault.add(row)
    if (!allowed(owner)) throw Error()
    return 'saved' as const
  })
}
export function vaultRows(db: AppDB, owner: Owner) {
  return db.transaction('r', db.vault, db.deletion, async () => {
    if (!allowed(owner) || (await db.deletion.count())) throw Error()
    const rows = await db.vault
      .orderBy('created')
      .reverse()
      .limit(limit + 1)
      .toArray()
    if (!allowed(owner) || rows.length > limit || rows.length !== (await db.vault.count()) || !allowed(owner))
      throw Error()
    return note.array().parse(rows)
  })
}
export function removeVault(db: AppDB, id: string, owner: Owner) {
  return db.transaction('rw', db.vault, db.deletion, async () => {
    if (!allowed(owner) || (await db.deletion.count()) || !allowed(owner)) throw Error()
    await db.vault.delete(id)
    if (!allowed(owner)) throw Error()
  })
}
export function vaultZip(rows: VaultNote[], settings: Settings) {
  if (!rows.length || rows.length > limit) throw Error()
  const data: Record<string, Uint8Array> = {}
  for (const row of rows) {
    const body = vaultMarkdown(row, settings)
    if (!body || data[filename(row)]) throw Error()
    data[filename(row)] = new TextEncoder().encode(body)
  }
  return zipSync(data, { level: 0 })
}
export async function syncVault(db: AppDB, approved: VaultNote[], owner: Owner) {
  return db.transaction('rw', [db.vault, db.deletion, db.files, db.fileBodies, db.modeFiles], async () => {
    const rows = await vaultRows(db, owner)
    if (!rows.length || JSON.stringify(rows) !== JSON.stringify(approved)) throw Error()
    let added = 0
    for (const row of rows) {
      const body = vaultMarkdown(row, owner.settings)
      if (!body || !allowed(owner)) throw Error()
      // ZIP entries use opaque filenames. Library titles may accompany AI evidence.
      const title = '保管庫 ' + new Date(row.created).toISOString().replace('T', ' ').replace('Z', ' UTC')
      if (containsStoredKey(title, owner.settings)) throw Error()
      const existing = await db.files.get({ vaultId: row.id })
      if (existing) {
        const content = await db.fileBodies.get(existing.id)
        if (!content || content.kind || content.body !== body || existing.title !== title) throw Error()
        continue
      }
      const id = crypto.randomUUID()
      if (await db.modeFiles.where({ fileId: id }).count()) throw Error()
      if (!(await addDocument(db, id, { title, body }, row.id))) throw Error()
      added++
    }
    if (!allowed(owner)) throw Error()
    return { added, skipped: rows.length - added }
  })
}

export function vaultGrant(mode: import('./modes').Mode | undefined, settings: Settings) {
  if (!mode || mode.noSave || settings.privateMode || mode.vaultAuto?.mode !== mode.id) return
  return mode.vaultAuto
}
export async function saveEndedVault(
  db: AppDB,
  id: string,
  grant: NonNullable<ReturnType<typeof vaultGrant>>,
  owner: Owner,
) {
  return db.transaction('rw', tables(db), async () => {
    const row = await db.sessions.get(id)
    if (!row || (row.vaultOutcome && row.vaultOutcome !== 'unconfirmed') || (await db.deletion.count())) return
    const eligible =
      allowed(owner) &&
      row.modeId === grant.mode &&
      !row.imported &&
      !row.mergeId &&
      !row.saveIncomplete &&
      row.endedAt !== null &&
      !row.transcriptRevision &&
      vaultGrant(await db.modes.get(grant.mode), owner.settings)?.consent === grant.consent
    const current = eligible ? await read(db, id, owner) : undefined
    const result = !current ? 'skipped' : current === 'duplicate' ? 'duplicate' : await saveVault(db, current, owner)
    await db.sessions.update(id, { vaultOutcome: result })
    if (result === 'saved' && !allowed(owner)) throw Error()
    return result
  })
}
