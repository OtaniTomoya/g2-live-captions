import 'fake-indexeddb/auto'
import { strFromU8, unzipSync } from 'fflate'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { AppDB, deleteAllData } from '../src/db'
import { BUILTIN_MODES } from '../src/modes'
import { previewVault, removeVault, saveVault, vaultMarkdown, vaultRows, vaultZip } from '../src/vault'
import { session } from './helpers/lifecycle'

const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const owner = { settings, active: () => true }
const id = crypto.randomUUID()
const mode = BUILTIN_MODES[0]!
let db: AppDB
beforeEach(async () => {
  db = new AppDB(crypto.randomUUID())
  await db.modes.add(mode)
  await db.sessions.add({ ...session(id), modeId: mode.id, endedAt: 300, gaps: [{ from: 130, to: 140 }] })
  await db.segments.add({ sessionId: id, at: 100, speaker: 'other', text: '元の発言', editedText: '訂正後の内容' })
  await db.segments.add({ sessionId: id, at: 150, speaker: 'other', text: '非公開タブ', source: 'tab' })
})
afterEach(async () => {
  await db.delete()
  vi.restoreAllMocks()
})
async function preview() {
  const result = await previewVault(db, id, owner)
  if (!result || result === 'duplicate') throw Error()
  return result
}
it('creates only one independent literal local note and excludes tab audio', async () => {
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(Error())
  const data = await preview()
  expect(await Promise.all([saveVault(db, data, owner), saveVault(db, data, owner)])).toEqual(['saved', 'duplicate'])
  const rows = await vaultRows(db, owner)
  const row = rows[0]!
  const markdown = vaultMarkdown(row, settings)
  expect(markdown).toContain('訂正後の内容')
  expect(markdown).toContain('一部の音声')
  expect(markdown).not.toContain('元の発言')
  expect(markdown).not.toContain('非公開タブ')
  expect(strFromU8(unzipSync(vaultZip(rows, settings))['G2-' + row.id + '.md']!)).toBe(markdown)
  expect(network).not.toHaveBeenCalled()
  await removeVault(db, row.id, owner)
  expect(await db.vault.count()).toBe(0)
  await saveVault(db, data, owner)
  await deleteAllData(db)
  expect(await db.vault.count()).toBe(0)
})
it('blocks stale, private and deleted inputs', async () => {
  const data = await preview()
  await db.sessions.update(id, { transcriptRevision: 1 })
  expect(await saveVault(db, data, owner)).toBe('changed')
  expect(await previewVault(db, id, { ...owner, settings: { ...settings, privateMode: true } })).toBeUndefined()
  await db.deletion.add({ scope: 'all', id: crypto.randomUUID() })
  expect(await previewVault(db, id, owner)).toBeUndefined()
  expect(await db.vault.count()).toBe(0)
})
it('keeps untrusted embeds in a literal code block', () => {
  const row = {
    id: crypto.randomUUID(),
    sessionId: id,
    speech: '```\n![[example]]\n![alt](https://example.invalid/x)',
    incomplete: false,
    created: 1,
  }
  expect(vaultMarkdown(row, settings)).toContain('\n````\n' + row.speech + '\n````\n')
  expect(vaultMarkdown({ ...row, speech: '\u202e危険' }, settings)).toBeUndefined()
  expect(vaultMarkdown({ ...row, id: '../outside' }, settings)).toBeUndefined()
})
it('refuses 101 notes without evicting existing notes or truncating speech', async () => {
  const data = await preview()
  const full = Array.from({ length: 100 }, (_, i) => ({
    id: crypto.randomUUID(),
    sessionId: crypto.randomUUID(),
    created: i,
    speech: '既存のノート',
    incomplete: false,
  }))
  await db.vault.bulkAdd(full)
  expect(await saveVault(db, data, owner)).toBe('full')
  expect(await db.vault.count()).toBe(100)
  expect(vaultMarkdown({ ...full[0]!, speech: '長'.repeat(32001) }, settings)).toBeUndefined()
  expect(() => vaultZip([...full, full[0]!], settings)).toThrow()
  expect(() => vaultZip([full[0]!, full[0]!], settings)).toThrow()
})
it('leaves vault copies out of portable snapshots and blocks private reads and writes', async () => {
  const data = await preview()
  const locked = { ...owner, settings: { ...settings, privateMode: true } }
  expect(await saveVault(db, data, locked)).toBe('changed')
  const copy = {
    id: crypto.randomUUID(),
    sessionId: id,
    created: 1,
    speech: '保管庫だけに存在する文字列',
    incomplete: false,
  }
  await db.vault.add(copy)
  await expect(vaultRows(db, locked)).rejects.toThrow()
  await expect(removeVault(db, copy.id, locked)).rejects.toThrow()
  const { createSnapshot } = await import('../src/backup-snapshot')
  const { bytes } = await createSnapshot(db, settings, () => true, new AbortController().signal)
  const raw = new TextDecoder().decode(bytes)
  expect(raw).not.toContain(copy.speech)
  expect(raw).not.toContain(copy.id)
})
