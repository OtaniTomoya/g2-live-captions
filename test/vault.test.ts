import 'fake-indexeddb/auto'
import { strFromU8, unzipSync } from 'fflate'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { AppDB, deleteAllData } from '../src/db'
import { BUILTIN_MODES } from '../src/modes'
import { previewVault, removeVault, saveVault, syncVault, vaultMarkdown, vaultRows, vaultZip } from '../src/vault'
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

it('copies notes once without linking, overwriting moves or cascading deletion', async () => {
  await saveVault(db, await preview(), owner)
  const rows = await vaultRows(db, owner)
  const row = rows[0]!
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(Error())
  expect(await Promise.all([syncVault(db, rows, owner), syncVault(db, rows, owner)])).toEqual([
    { added: 1, skipped: 0 },
    { added: 0, skipped: 1 },
  ])
  expect(await db.modeFiles.count()).toBe(0)
  const copy = (await db.files.get({ vaultId: row.id }))!
  expect((await db.fileBodies.get(copy.id))?.body).toBe(vaultMarkdown(row, settings))
  await db.files.update(copy.id, { folderId: 'moved' })
  expect(await syncVault(db, rows, owner)).toEqual({ added: 0, skipped: 1 })
  expect((await db.files.get(copy.id))?.folderId).toBe('moved')
  await removeVault(db, row.id, owner)
  expect(await db.files.count()).toBe(1)
  expect(network).not.toHaveBeenCalled()
})
it.each(['changed', 'conflict', 'linked', 'private', 'expired', 'orphan', 'hidden'])(
  'rejects entire note sync on %s',
  async (reason) => {
    await saveVault(db, await preview(), owner)
    const first = (await vaultRows(db, owner))[0]!
    const second = { ...first, id: crypto.randomUUID(), created: first.created + 1, sessionId: crypto.randomUUID() }
    await db.vault.add(second)
    const rows = await vaultRows(db, owner)
    if (reason === 'changed') await db.vault.update(first.id, { speech: '変更' })
    if (reason === 'conflict')
      await db.files.add({ id: first.id, vaultId: first.id, title: '保持', bytes: 1, createdAt: 0 })
    if (reason === 'linked') await db.modeFiles.add({ modeId: mode.id, fileId: first.id })
    if (reason === 'orphan') await db.fileBodies.add({ id: first.id, body: '保持' })
    if (reason === 'hidden') {
      await db.vault.update(first.id, { speech: '\u202E危険' })
      rows[1]!.speech = '\u202E危険'
    }
    if (reason === 'linked' || reason === 'orphan')
      vi.spyOn(crypto, 'randomUUID')
        .mockReturnValueOnce(crypto.randomUUID())
        .mockReturnValueOnce(first.id as ReturnType<typeof crypto.randomUUID>)
    await expect(
      syncVault(db, rows, {
        settings: { ...settings, privateMode: reason === 'private' },
        active: () => reason !== 'expired',
      }),
    ).rejects.toThrow()
    expect(await db.files.count()).toBe(reason === 'conflict' ? 1 : 0)
    expect(await db.fileBodies.count()).toBe(reason === 'orphan' ? 1 : 0)
    if (reason === 'orphan') expect((await db.fileBodies.get(first.id))?.body).toBe('保持')
  },
)
it('refuses a modified copy even when the title is unchanged', async () => {
  await saveVault(db, await preview(), owner)
  const rows = await vaultRows(db, owner)
  await syncVault(db, rows, owner)
  const key = (await db.files.toArray())[0]!.id
  await db.fileBodies.update(key, { body: '別の内容' })
  await expect(syncVault(db, rows, owner)).rejects.toThrow()
  expect((await db.fileBodies.get(key))?.body).toBe('別の内容')
})
it('recreates a deleted file without reviving references or stale deletion requests', async () => {
  const { library, changeFile, setReference } = await import('../src/files')
  await saveVault(db, await preview(), owner)
  const rows = await vaultRows(db, owner)
  await syncVault(db, rows, owner)
  const { generation, items } = await library(db)
  const previous = items[0]!
  expect(await setReference(db, generation, mode.id, previous.id, true, owner.active)).toBe('saved')
  expect(await changeFile(db, generation, previous, owner.active)).toBe('saved')
  expect(await syncVault(db, rows, owner)).toEqual({ added: 1, skipped: 0 })
  expect(await db.modeFiles.count()).toBe(0)
  expect(await changeFile(db, generation, previous, owner.active)).toBe('changed')
  expect(await db.files.count()).toBe(1)
})
it('handles a full vault without truncating or importing a partial overflow', async () => {
  const many = Array.from({ length: 101 }, (_, created) => ({
    id: crypto.randomUUID(),
    sessionId: crypto.randomUUID(),
    created,
    speech: '会話' + created,
    incomplete: false,
  }))
  await db.vault.bulkAdd(many.slice(0, 100))
  const rows = await vaultRows(db, owner)
  await db.vault.add(many[100]!)
  await expect(syncVault(db, rows, owner)).rejects.toThrow()
  expect(await db.files.count()).toBe(0)
  await db.vault.delete(many[100]!.id)
  expect(await syncVault(db, rows, owner)).toEqual({ added: 100, skipped: 0 })
  expect(await db.fileBodies.count()).toBe(100)
})
it('preserves unlinked documents and folder indexes across the v28 upgrade', async () => {
  const { default: Dexie } = await import('dexie')
  const name = crypto.randomUUID()
  const old = new Dexie(name)
  old.version(28).stores({ files: 'id,folderId', fileBodies: 'id', vault: 'id,&sessionId,created' })
  const note = {
    id: crypto.randomUUID(),
    sessionId: crypto.randomUUID(),
    speech: '保存済み',
    created: 10,
    incomplete: false,
  }
  await old.table('vault').add(note)
  for (const id of ['one', 'two']) {
    await old.table('files').add({ id, folderId: 'folder', title: '旧資料', bytes: 3, createdAt: 1 })
    await old.table('fileBodies').add({ id, body: '旧' })
  }
  old.close()
  const next = new AppDB(name)
  try {
    expect(await next.files.where('folderId').equals('folder').count()).toBe(2)
    expect(await syncVault(next, await vaultRows(next, owner), owner)).toEqual({ added: 1, skipped: 0 })
    expect(await next.files.count()).toBe(3)
    expect((await next.fileBodies.get('one'))?.body).toBe('旧')
  } finally {
    await next.delete()
  }
})
