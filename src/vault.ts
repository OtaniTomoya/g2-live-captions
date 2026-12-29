import { zipSync } from 'fflate'
import { z } from 'zod'
import { backupCredential } from './backup-credential'
import { containsStoredKey, type Settings } from './config'
import type { AppDB } from './db'
import { hasVisibleText } from './file-text'
import { addDocument, importText } from './files'
import { hindsightSpeech } from './hindsight'

const deliveryReceipt = z
  .strictObject({
    attempt: z.uuidv4(),
    revision: z.uuidv4(),
    started: z.int().nonnegative(),
    status: z.enum([
      'missingFile',
      'different',
      'pending',
      'verified',
      'matched',
      'cancelled',
      'access',
      'missing',
      'full',
      'conflict',
      'unknown',
      'unsafe',
      'failed',
    ]),
  })
  .optional()
const note = z.strictObject({
  obsidian: deliveryReceipt,
  webdav: deliveryReceipt,
  github: z
    .strictObject({
      attempt: z.uuidv4(),
      revision: z.uuidv4(),
      started: z.int().nonnegative(),
      status: z.enum([
        'pending',
        'cancelled',
        'access',
        'rate',
        'conflict',
        'unknown',
        'unavailable',
        'unsafe',
        'created',
      ]),
    })
    .optional(),
  source: z.literal('markdown').optional(),
  position: z.int().min(1).max(100).optional(),
  id: z.uuidv4(),
  sessionId: z.string().min(1).max(128),
  created: z.int().nonnegative().max(8640000000000000),
  speech: z.string().min(1).max(32000),
  incomplete: z.boolean(),
})
export type VaultNote = z.infer<typeof note>
export type VaultOwner = { settings: Settings; active: () => boolean }
const limit = 100
const allowed = ({ settings, active }: VaultOwner) => !settings.privateMode && active()
const tables = (db: AppDB) => [db.vault, db.sessions, db.segments, db.modes, db.deletion]
export const vaultFilename = (row: VaultNote) => 'G2-' + row.id + '.md'
export function vaultExcerpt(value: string, max: number) {
  return Array.from(value.replace(/^[\s\p{Default_Ignorable_Code_Point}\u2800]+/u, ''))
    .slice(0, max)
    .join('')
}
function credentialField(value: string) {
  // Exempt only single-character keyboard shortcuts. Longer values
  // and prefixed fields such as SharedAccessKey still need screening.
  const visible = value
    .normalize('NFKC')
    .replace(/\saccesskey\s*=\s*(?:"[^"\s]"|'[^'\s]'|[^\s"'=<>\x60])(?=[\s>]|\/>)/giu, ' ')
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}\u2800*_`~]/gu, '')
  return /(?:access[ -]?key(?:[ -]?id)?|api[ -]?key|authorization|password|(?:access|auth|refresh|api|private|secret)[ -]?token|client[ -]?secret|(?:private|secret)[ -]?key|token|secret|apiキー|パスワード|秘密鍵|トークン)["']?\s*[:=]\s*\S/iu.test(
    visible,
  )
}
export function vaultMarkdown(row: VaultNote, settings: Settings) {
  if (
    settings.privateMode ||
    !note.safeParse(row).success ||
    (row.source === 'markdown'
      ? !row.position || row.sessionId !== 'markdown:' + row.id || row.incomplete
      : row.position !== undefined) ||
    containsStoredKey(vaultFilename(row), settings) ||
    (row.source === 'markdown' && credentialField(row.speech)) ||
    backupCredential(row.speech, settings)
  )
    return
  const text = row.speech.replace(/\r\n?/gu, '\n')
  if (
    /[\p{Bidi_Control}\p{Cs}\p{Cc}\p{Zl}\p{Zp}]/u.test(
      text.replace(row.source === 'markdown' ? /[\n\t]/gu : /\n/gu, ''),
    )
  )
    return
  // A longer delimiter keeps even spoken Markdown inside one literal code block.
  let width = 3
  for (const match of text.matchAll(/`+/g)) width = Math.max(width, match[0].length + 1)
  if (width > 128) return
  const fence = '`'.repeat(width)
  const title =
    '# ' +
    (row.source === 'markdown' ? '取り込んだノート ' + row.position : '会話の文字起こし') +
    '\n\n' +
    new Date(row.created).toISOString() +
    '\n\n'
  const body =
    title + (row.incomplete ? '一部の音声が抜けています。\n\n' : '') + fence + '\n' + text + '\n' + fence + '\n'
  if (!containsStoredKey(body, settings)) return body
}
async function read(db: AppDB, id: string, owner: VaultOwner) {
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
export function previewVault(db: AppDB, id: string, owner: VaultOwner) {
  return db.transaction('r', tables(db), () => read(db, id, owner))
}
export function saveVault(db: AppDB, preview: VaultPreview, owner: VaultOwner) {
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
export function vaultRows(db: AppDB, owner: VaultOwner) {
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
export function removeVault(db: AppDB, id: string, owner: VaultOwner) {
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
    if (!body || data[vaultFilename(row)]) throw Error()
    data[vaultFilename(row)] = new TextEncoder().encode(body)
  }
  return zipSync(data, { level: 0 })
}
export async function syncVault(db: AppDB, approved: VaultNote[], owner: VaultOwner) {
  return db.transaction('rw', [db.vault, db.deletion, db.files, db.fileBodies, db.modeFiles], async () => {
    const rows = await vaultRows(db, owner)
    if (!rows.length || JSON.stringify(rows) !== JSON.stringify(approved)) throw Error()
    let added = 0
    for (const row of rows) {
      const body = vaultMarkdown(row, owner.settings)
      if (!body || !allowed(owner)) throw Error()
      // ZIP entries use opaque filenames. Library titles may accompany AI evidence.
      const title =
        (row.source === 'markdown' ? '保管庫 取込 ' + row.position + ' ' : '保管庫 ') +
        new Date(row.created).toISOString().replace('T', ' ').replace('Z', ' UTC')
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
  owner: VaultOwner,
  // A null remote callback means no request can be dispatched.
  folder?: ((note: VaultNote | undefined) => Promise<void>) | null,
  github?: ((note: VaultNote | undefined) => Promise<void>) | null,
  dav?: ((note: VaultNote | undefined) => Promise<void>) | null,
  obs?: ((note: VaultNote | undefined) => Promise<void>) | null,
) {
  let created: VaultNote | undefined
  const outcome = await db.transaction('rw', tables(db), async () => {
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
    if ((folder || github || dav || obs) && result === 'saved')
      created = await db.vault.where('sessionId').equals(id).first()
    await db.sessions.update(id, {
      vaultOutcome: result,
      ...(obs !== undefined ? { obsOutcome: obs === null ? ('skipped' as const) : ('unconfirmed' as const) } : {}),
      ...(dav !== undefined ? { davOutcome: dav === null ? ('skipped' as const) : ('unconfirmed' as const) } : {}),
      ...(github !== undefined
        ? { githubOutcome: github === null ? ('skipped' as const) : ('unconfirmed' as const) }
        : {}),
      ...(folder !== undefined ? { folderOutcome: 'unconfirmed' as const } : {}),
    })
    if (result === 'saved' && !allowed(owner)) throw Error()
    return result
  })
  if (outcome) {
    const results = await Promise.allSettled([folder, github, dav, obs].map(async (deliver) => deliver?.(created)))
    if (results.some((result) => result.status === 'rejected')) throw Error('vault delivery failed')
  }
  return outcome
}

import { epoch } from './notes'
export class MarkdownProblem extends Error {}
export async function previewMarkdown(files: readonly File[], owner: VaultOwner, signal: AbortSignal) {
  if (!files.length || files.length > limit) throw new MarkdownProblem('一度に選べるのは100件までです。')
  const rows: VaultNote[] = []
  const importedAt = Date.now()
  for (const file of files) {
    if (!allowed(owner)) throw Error()
    const problem = (reason: string) => new MarkdownProblem(rows.length + 1 + '件目を読み込めません。' + reason)
    if (!/[.](?:md|markdown)$/iu.test(file.name)) throw problem('拡張子は .md または .markdown にしてください。')
    if (file.size > 32000 || !file.size) throw problem('1〜32,000バイトのファイルを選んでください。')
    const { body } = await importText(file, signal).catch(() => {
      throw problem('UTF-8のファイルを選び直してください。')
    })
    const speech = body.replace(/\r\n?/gu, '\n')
    const id = crypto.randomUUID()
    const row: VaultNote = {
      id,
      sessionId: 'markdown:' + id,
      created: importedAt,
      speech,
      incomplete: false,
      source: 'markdown',
      position: rows.length + 1,
    }
    if (!allowed(owner)) throw Error()
    if (!hasVisibleText(speech)) throw problem('本文が空です。')
    if (!vaultMarkdown(row, owner.settings)) throw problem('制御文字や認証情報を確認してください。')
    rows.push(row)
  }
  return rows
}

export function importMarkdown(db: AppDB, rows: readonly VaultNote[], owner: VaultOwner, generation: string) {
  return db.transaction('rw', db.vault, db.deletion, db.noteEpoch, async () => {
    if (generation !== (await epoch(db))) throw Error()
    if (!rows.length || rows.length > limit) throw Error()
    const existing = await vaultRows(db, owner)
    const known = new Set(existing.map((r) => r.speech.replace(/\r\n?/gu, '\n')))
    const additions: VaultNote[] = []
    for (const row of rows) {
      if (
        row.source !== 'markdown' ||
        row.sessionId !== 'markdown:' + row.id ||
        row.incomplete ||
        !hasVisibleText(row.speech) ||
        new TextEncoder().encode(row.speech).length > 32000 ||
        !vaultMarkdown(row, owner.settings)
      )
        throw Error()
      if (known.has(row.speech)) continue
      known.add(row.speech)
      additions.push(row)
    }
    if (existing.length + additions.length > limit) return 'full' as const
    if (!allowed(owner)) throw Error()
    if (additions.length) await db.vault.bulkAdd(additions)
    if (!allowed(owner)) throw Error()
    return additions.length
  })
}
