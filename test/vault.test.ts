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

it.each(['library', 'mode'])('finds synced vault speech via %s without sending local IDs', async (path) => {
  const { documentCredential } = await import('../src/config')
  const { findPassages } = await import('../src/library-search')
  const { libraryRank } = await import('../src/library-rank')
  const { rankReferences } = await import('../src/reference-rank')
  const { lookupReferences } = await import('../src/cues/references')
  const { library, setReference } = await import('../src/files')
  const row = {
    id: crypto.randomUUID(),
    sessionId: id,
    created: Date.UTC(2026, 10, 5),
    speech: '青葉の納期は木曜です。',
    incomplete: false,
  }
  await db.vault.add(row)
  await syncVault(db, await vaultRows(db, owner), owner)
  const { items, generation } = await library(db)
  const file = items[0]!
  const query = '青葉の納期'
  const signal = new AbortController().signal
  vi.stubGlobal(
    'Worker',
    class {
      onmessage?: (event: { data: unknown }) => void
      postMessage(input: {
        question: string
        query: string
        files: { title: string; body: string; ordinal: number }[]
      }) {
        if (path === 'mode') return this.onmessage?.({ data: rankReferences(input) })
        const rank = libraryRank(input.question)
        for (const f of input.files) rank.scan(f.ordinal, f.title, f.body)
        this.onmessage?.({ data: rank.result() })
      }
      terminate() {}
    },
  )
  try {
    if (path === 'library') {
      const result = await findPassages(
        db,
        items,
        query,
        signal,
        () => {},
        (text) => documentCredential(text, settings),
      )
      expect(result.skipped).toBe(false)
      expect(result.passages[0]?.text).toContain('木曜')
    } else {
      const linked = { ...mode, useReferences: true }
      await db.modes.put(linked)
      await setReference(db, generation, mode.id, file.id, true, owner.active)
      const result = await lookupReferences(db, linked, query, signal, 'typed', () => settings)
      expect(result).toMatchObject({ hits: [expect.objectContaining({ text: expect.stringContaining('木曜') })] })
    }
    expect(file.title).not.toContain(row.id)
    expect(file.title).not.toContain(file.id)
  } finally {
    vi.unstubAllGlobals()
  }
})

it('browses local notes, hides links and discards the displayed note on deletion', async () => {
  const { VaultReader } = await import('../src/lifecycle/vault-reader')
  const row = {
    id: crypto.randomUUID(),
    sessionId: id,
    speech: '最新 https://example.invalid/a ' + '長い会話'.repeat(250),
    created: 20,
    incomplete: true,
  }
  await db.vault.bulkAdd([
    row,
    { ...row, created: 10, id: crypto.randomUUID(), sessionId: crypto.randomUUID(), speech: '古い会話' },
  ])
  const screens: string[] = []
  const reader = new VaultReader(
    db,
    settings,
    (f) => screens.push(f.text.main ?? ''),
    () => reader.dispose(),
  )
  reader.open()
  await vi.waitFor(() => expect(screens.at(-1)).toContain('最新'))
  expect(screens.at(-1)).toContain('中断あり')
  reader.input({ kind: 'scrollDown' })
  expect(screens.at(-1)).toContain('古い会話')
  reader.input({ kind: 'scrollUp' })
  reader.input({ kind: 'click' })
  expect(screens.at(-1)).toContain('最新')
  reader.input({ kind: 'scrollDown' })
  expect(screens.at(-1)).not.toContain('最新')
  expect(screens.join('')).not.toContain('example.invalid')
  await db.vault.delete(row.id)
  await vi.waitFor(() => expect(screens.at(-1)).toContain('保管庫 1/1'))
  reader.input({ kind: 'click' })
  expect(screens.at(-1)).toBe('古い会話')
  reader.input({ kind: 'doubleClick' })
  expect(screens.at(-1)).toContain('保管庫')
  reader.input({ kind: 'doubleClick' })
  const count = screens.length
  reader.draw()
  expect(screens).toHaveLength(count)
})

it('does not open the vault in private mode and discards late reads on exit', async () => {
  const { VaultReader } = await import('../src/lifecycle/vault-reader')
  const row = { id: crypto.randomUUID(), sessionId: id, speech: '秘密の本文', created: 20, incomplete: true }
  await db.vault.add(row)
  const screens: string[] = []
  const start = vi.spyOn(db, 'transaction')
  const locked = new VaultReader(
    db,
    { ...settings, privateMode: true },
    (f) => screens.push(f.text.main ?? ''),
    () => locked.dispose(),
  )
  locked.open()
  expect(screens.at(-1)).toContain('プライベート')
  expect(start).not.toHaveBeenCalled()
  locked.dispose()
  const reader = new VaultReader(
    db,
    settings,
    (f) => screens.push(f.text.main ?? ''),
    () => reader.dispose(),
  )
  reader.open()
  reader.settingsChanged()
  await db.vault.clear()
  reader.draw()
  expect(screens.join('')).not.toContain('秘密の本文')
  expect(screens).toHaveLength(2)
})
it('shows an empty vault and omits reconstructed credentials', async () => {
  const { VaultReader } = await import('../src/lifecycle/vault-reader')
  const screens: string[] = []
  const reader = new VaultReader(
    db,
    {
      ...settings,
      search: { ...settings.search, tavily: { ...settings.search.tavily, apiKey: 'sensitive-test-string' } },
    },
    (f) => screens.push(f.text.main ?? ''),
    () => reader.dispose(),
  )
  reader.open()
  await vi.waitFor(() => expect(screens.at(-1)).toContain('ノートがありません'))
  await db.vault.add({
    id: crypto.randomUUID(),
    sessionId: id,
    speech: 'sensitive-\u200Btest-string',
    created: 20,
    incomplete: false,
  })
  await vi.waitFor(() => expect(screens.at(-1)).toContain('保管庫 1/1'))
  reader.input({ kind: 'click' })
  expect(screens.join('')).not.toContain('sensitive')
  reader.dispose()
})

it('recovers from an unavailable vault only on retry and stops after disposal', async () => {
  const { VaultReader } = await import('../src/lifecycle/vault-reader')
  const screens: string[] = []
  await db.deletion.add({ scope: 'all', id: crypto.randomUUID() })
  const reader = new VaultReader(
    db,
    settings,
    (f) => screens.push(f.text.main ?? ''),
    () => reader.dispose(),
  )
  reader.open()
  await vi.waitFor(() => expect(screens.at(-1)).toContain('読込失敗'))
  await db.deletion.clear()
  expect(screens.at(-1)).toContain('再試行')
  reader.input({ kind: 'click' })
  await vi.waitFor(() => expect(screens.at(-1)).toContain('ノートがありません'))
  reader.input({ kind: 'longPress' })
  const n = screens.length
  reader.input({ kind: 'click' })
  reader.draw()
  expect(screens).toHaveLength(n)
})
it('paginates the entire maximum length note within the reader frame', async () => {
  const { VaultReader } = await import('../src/lifecycle/vault-reader')
  const { fits } = await import('../src/glasses/text')
  const { rebuildContents } = await import('../src/glasses/layout')
  const speech = 'あいう漢字'.repeat(6399) + '終わりです'
  await db.vault.add({ id: crypto.randomUUID(), sessionId: id, created: 10, speech, incomplete: true })
  const frames: import('../src/glasses/frame').Frame[] = []
  const reader = new VaultReader(
    db,
    settings,
    (f) => frames.push(f),
    () => reader.dispose(),
  )
  reader.open()
  await vi.waitFor(() => expect(frames.at(-1)?.text.main).toContain('保管庫 1/1'))
  frames.length = 0
  reader.input({ kind: 'click' })
  while (!frames.at(-1)?.text.main?.includes('終わりです') && frames.length < 500) reader.input({ kind: 'scrollDown' })
  expect(
    frames
      .map((f) => f.text.main)
      .join('')
      .replaceAll('\n', ''),
  ).toBe(speech)
  for (const f of frames) {
    const main = f.text.main!
    expect(main.length).toBeLessThanOrEqual(900)
    expect(main.split('\n').length).toBeLessThanOrEqual(7)
    expect(main.split('\n').every((l) => fits(l, 568))).toBe(true)
    expect(fits(f.text.footer!, 568)).toBe(true)
    expect(rebuildContents(f.layout, f.text).main).toBe(main)
  }
  reader.dispose()
})

it('removes a bare link reconstructed by a missing glyph from both preview and pages', async () => {
  const { VaultReader } = await import('../src/lifecycle/vault-reader')
  const screens: string[] = []
  await db.vault.add({
    id: crypto.randomUUID(),
    sessionId: id,
    created: 10,
    speech: '先頭 example.com⚠id=123。次の発言',
    incomplete: false,
  })
  const reader = new VaultReader(
    db,
    settings,
    (f) => screens.push(f.text.main ?? ''),
    () => reader.dispose(),
  )
  reader.open()
  await vi.waitFor(() => expect(screens.at(-1)).toContain('先頭'))
  const preview = screens.at(-1)
  reader.input({ kind: 'click' })
  reader.dispose()
  for (const text of [preview, screens.at(-1)]) {
    expect(text).not.toContain('example.com')
    expect(text).not.toContain('id=123')
    expect(text).toContain('次の発言')
  }
})

it('previews complete graphemes and checks the unabridged source again before sending', async () => {
  const { pinPreview, pinVault } = await import('../src/vault-pin')
  const speech = '日'.repeat(599) + 'か\u3099' + '本文末尾'
  const row = { id: crypto.randomUUID(), sessionId: id, created: 1, incomplete: false, speech }
  expect(pinPreview(row, settings)).toEqual({ text: speech.slice(0, -4), truncated: true })
  expect(pinPreview(row, { ...settings, privateMode: true })).toBeUndefined()
  expect(pinPreview({ ...row, speech: speech + ' ' + 'a'.repeat(60) }, settings)).toBeUndefined()
  await db.vault.add(row)
  const revoked = vi.fn()
  const pin = await pinVault(db, row, settings, () => true, revoked)
  const first = await pin?.read()
  expect(first?.text).toBe(speech.slice(0, -4))
  await db.vault.update(row.id, { speech: speech + '追記' })
  expect(await pin?.read()).toBeUndefined()
  expect(first?.signal.aborted).toBe(true)
  expect(revoked).toHaveBeenCalledOnce()
  expect(await pinVault(db, row, settings, () => true, revoked)).toBeUndefined()
})
it('interrupts a pending cue on deletion even before another read', async () => {
  const { pinVault } = await import('../src/vault-pin')
  await saveVault(db, await preview(), owner)
  const row = (await vaultRows(db, owner))[0]!
  const revoked = vi.fn()
  const pin = await pinVault(db, row, settings, () => true, revoked)
  const first = await pin?.read()
  expect(first?.signal.aborted).toBe(false)
  await removeVault(db, row.id, owner)
  await vi.waitFor(() => expect(first?.signal.aborted).toBe(true))
  pin?.revoke()
  expect(revoked).toHaveBeenCalledOnce()
})

it.each(['normal', 'full', 'manual', 'private', 'edited', 'deleted'] as const)(
  '§217 automatic vault projection %s',
  async (kind) => {
    const { saveEndedVault } = await import('../src/vault')
    const grant = { mode: mode.id, consent: crypto.randomUUID() }
    await db.modes.put({ ...mode, vaultAuto: grant })
    const data = await preview()
    if (kind === 'manual') await saveVault(db, data, owner)
    if (kind === 'edited') await db.sessions.update(id, { transcriptRevision: 1 })
    if (kind === 'deleted') await db.sessions.delete(id)
    if (kind === 'full')
      await db.vault.bulkAdd(
        Array.from({ length: 100 }, () => ({
          id: crypto.randomUUID(),
          created: 12,
          incomplete: false,
          sessionId: crypto.randomUUID(),
          speech: '他の会話',
        })),
      )
    const result = await saveEndedVault(
      db,
      id,
      grant,
      kind === 'private' ? { ...owner, settings: { ...settings, privateMode: true } } : owner,
    )
    expect(result).toBe(
      { normal: 'saved', manual: 'duplicate', full: 'full', private: 'skipped', edited: 'skipped', deleted: undefined }[
        kind
      ],
    )
    const rows = await db.vault.toArray()
    expect(rows.length).toBe(kind === 'full' ? 100 : kind === 'normal' || kind === 'manual' ? 1 : 0)
    if (kind === 'normal' || kind === 'manual') {
      expect(rows[0]?.speech).toEqual(data.speech)
      expect(rows[0]?.incomplete).toBe(true)
      await removeVault(db, rows[0]!.id, owner)
      expect(await saveEndedVault(db, id, grant, owner)).toBeUndefined()
      expect(await db.vault.count()).toBe(0)
      expect(await saveVault(db, data, owner)).toBe('saved')
    }
  },
)

it('§218 imports literal notes once across concurrent batches with no file metadata', async () => {
  const { previewMarkdown, importMarkdown } = await import('../src/vault')
  const files = [
    new File(['\ufeff# 表題\r\n![外部](https://example.invalid)'], '架空の題名.md', { lastModified: 17 }),
    new File(['# 表題\n![外部](https://example.invalid)'], '複製.markdown'),
  ]
  const preview = () => previewMarkdown(files, owner, new AbortController().signal)
  const a = await preview(),
    b = await preview()
  expect(await db.vault.count()).toBe(0)
  expect(await Promise.all([importMarkdown(db, a, owner, ''), importMarkdown(db, b, owner, '')])).toEqual([1, 0])
  const [row] = await vaultRows(db, owner)
  expect(JSON.stringify(row)).not.toContain('架空の題名')
  expect(row?.created).not.toBe(17)
  expect(vaultMarkdown(row!, settings)).toContain('取り込んだノート')
  expect(vaultMarkdown(row!, settings)).toContain('```\n# 表題\n![外部](https://example.invalid)\n```')
})
it.each([new Uint8Array([255]), 'a\0b', '文'.repeat(10667), '\u200b', '\u202e悪い'] as const)(
  '§218 rejects invalid input without partial imports %#',
  async (bad) => {
    const { previewMarkdown } = await import('../src/vault')
    await expect(
      previewMarkdown([new File(['正常'], 'a.md'), new File([bad], 'b.md')], owner, new AbortController().signal),
    ).rejects.toThrow()
    expect(await db.vault.count()).toBe(0)
  },
)
it('§218 checks capacity after duplicate detection and rolls back on revocation', async () => {
  const { previewMarkdown, importMarkdown } = await import('../src/vault')
  const batch = await previewMarkdown(
    ['同じ', '一つ', '二つ'].map((x) => new File([x], 'note.md')),
    owner,
    new AbortController().signal,
  )
  await db.vault.bulkAdd(
    Array.from({ length: 99 }, (_, i) => ({
      id: crypto.randomUUID(),
      sessionId: crypto.randomUUID(),
      created: 2,
      incomplete: false,
      speech: i ? '合成' + i : '同じ',
    })),
  )
  expect(await importMarkdown(db, batch, owner, '')).toBe('full')
  expect(await db.vault.count()).toBe(99)
  let active = true
  db.vault.hook('creating', () => {
    active = false
  })
  await expect(importMarkdown(db, batch.slice(0, 2), { settings, active: () => active }, '')).rejects.toThrow()
  expect(await db.vault.count()).toBe(99)
  expect(await importMarkdown(db, batch.slice(0, 2), owner, '')).toBe(1)
  expect(await db.vault.count()).toBe(100)
})

it('§218 rejects a confirmed preview left over from before erasure', async () => {
  const { previewMarkdown, importMarkdown } = await import('../src/vault')
  const batch = await previewMarkdown([new File(['削除前'], 'm.md')], owner, new AbortController().signal)
  await deleteAllData(db)
  await expect(importMarkdown(db, batch, owner, '')).rejects.toThrow()
  expect(await db.vault.count()).toBe(0)
})
it('§218 preserves tabs and distinguishes same-time files in the library', async () => {
  const { previewMarkdown, importMarkdown } = await import('../src/vault')
  const batch = await previewMarkdown(
    ['# 題\n\t- 文', '別の題'].map((x) => new File([x], 'memo.md')),
    owner,
    new AbortController().signal,
  )
  expect(await importMarkdown(db, batch, owner, '')).toBe(2)
  expect(await syncVault(db, await vaultRows(db, owner), owner)).toEqual({ added: 2, skipped: 0 })
  const files = await db.files.toArray()
  expect(new Set(files.map((f) => f.title)).size).toBe(2)
  expect((await db.fileBodies.toArray()).some((row) => row.body.includes('\t- 文'))).toBe(true)
})

it('§218 keeps imported notes local, strips links on the lens and revokes pins on deletion', async () => {
  const { previewMarkdown, importMarkdown } = await import('../src/vault')
  const { VaultReader } = await import('../src/lifecycle/vault-reader')
  const { pinVault } = await import('../src/vault-pin')
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(Error())
  const batch = await previewMarkdown(
    [new File(['会議の資料 https://example.invalid/docs'], 'meeting.md')],
    owner,
    new AbortController().signal,
  )
  expect(await importMarkdown(db, batch, owner, '')).toBe(1)
  const [row] = await vaultRows(db, owner)
  const screens: string[] = []
  const reader = new VaultReader(
    db,
    settings,
    (f) => screens.push(f.text.main ?? ''),
    () => reader.dispose(),
  )
  try {
    reader.open()
    await vi.waitFor(() => expect(screens.at(-1)).toContain('取込 1'))
    reader.input({ kind: 'click' })
    expect(screens.at(-1)).toContain('会議の資料')
    expect(screens.join('')).not.toContain('example.invalid')
    expect(await db.files.count()).toBe(0)
    const pin = await pinVault(
      db,
      row!,
      settings,
      () => true,
      () => {},
    )
    const first = await pin?.read()
    expect(first?.text).toBe(row?.speech)
    await removeVault(db, row!.id, owner)
    await vi.waitFor(() => expect(first?.signal.aborted).toBe(true))
    expect(network).not.toHaveBeenCalled()
  } finally {
    reader.dispose()
  }
})

it.each([
  ' accesskey=x/' + 'example/1+'.repeat(3),
  'SharedAccessKey=' + 'example/1+'.repeat(4) + 'abc=',
  'access_key: ' + 'example/1+'.repeat(4),
  'providerAccessKey="syntheticValue"',
  'aws_secret_access_key: ' + 'example/1+'.repeat(4),
  'AWS_SECRET_ACCESS_KEY=' + 'example/1+'.repeat(4),
  '"secretAccessKey": "' + 'example/1+'.repeat(4) + '"',
  '**Secret Access Key**: ' + 'example/1+'.repeat(4),
  'aws_access_key_id: syntheticValue',
  'X-API-Key: syntheticValue',
  'openaiApiKey: syntheticValue',
  '**API Key**: syntheticValue',
  '`ProviderAccessToken`: syntheticValue',
  '__api_key__: syntheticValue',
  'api_key: "syntheticValue"',
  'OPENAI_API_KEY=syntheticValue',
  '"apiKey": "syntheticValue"',
  'Authorization: syntheticValue',
  'ＡＰＩ＿ＫＥＹ：syntheticValue',
  'access-token: syntheticValue',
])('§218 rejects credential fields before preview %#', async (field) => {
  const { previewMarkdown } = await import('../src/vault')
  await expect(
    previewMarkdown(
      [new File(['普通の文'], 'one.md'), new File([field], 'two.md')],
      owner,
      new AbortController().signal,
    ),
  ).rejects.toThrow('2件目')
  expect(await db.vault.count()).toBe(0)
})
it('§218 keeps original batch positions in ZIP after deduplication', async () => {
  const { previewMarkdown, importMarkdown } = await import('../src/vault')
  const batch = await previewMarkdown(
    ['同一', '同一', '別のノート'].map((text) => new File([text], 'n.md')),
    owner,
    new AbortController().signal,
  )
  await importMarkdown(db, batch, owner, '')
  const rows = await vaultRows(db, owner)
  const files = Object.values(unzipSync(vaultZip(rows, settings)))
    .map((x) => strFromU8(x))
    .join('\n')
  expect(files).toContain('# 取り込んだノート 1')
  expect(files).not.toContain('# 取り込んだノート 2')
  expect(files).toContain('# 取り込んだノート 3')
})

it.each(['"s"', 's'])('§218 preserves a literal HTML keyboard shortcut %s in Markdown', async (shortcut) => {
  const { previewMarkdown } = await import('../src/vault')
  const speech = '<button accesskey=' + shortcut + '>保存</button>'
  const rows = await previewMarkdown([new File([speech], 'note.md')], owner, new AbortController().signal)
  expect(rows[0]?.speech).toBe(speech)
})

it.each([
  'write',
  'conflict',
  'same',
  'appeared',
  'withdraw',
  'inactive',
  'deleted',
  'busy',
  'readback',
  'occupied',
  'beforeWrite',
  'deletedAtClose',
  'afterClose',
  'replaced',
  'empty',
  'quota',
] as const)('§219 local directory %s', async (kind) => {
  const { scanDirectory, copyDirectory } = await import('../src/vault-directory')
  await saveVault(db, await preview(), owner)
  const row = (await vaultRows(db, owner))[0]!
  const text = vaultMarkdown(row, settings)!
  let available = kind === 'empty' || kind === 'same' || kind === 'conflict'
  let live = true
  let content = kind === 'same' ? text : kind === 'conflict' ? '変更済み' : ''
  const stream = {
    write: vi.fn(async () => {
      if (kind === 'inactive') live = false
      if (kind === 'quota') throw new DOMException('', 'QuotaExceededError')
    }),
    abort: vi.fn(async () => {}),
    close: vi.fn(async () => {
      if (kind !== 'readback') content = text
      if (kind === 'afterClose') granted = false
    }),
  }
  const file = {
    isSameEntry: async (other: unknown) => other === file,
    getFile: vi.fn(async () => {
      if (kind === 'deletedAtClose' && stream.write.mock.calls.length) await db.vault.delete(row.id)
      return new File([content], 'note.md')
    }),
    createWritable: vi.fn(async () => {
      if (kind === 'beforeWrite') granted = false
      if (kind === 'occupied') content = '追加'
      return stream
    }),
  }
  let granted = true
  const getFileHandle = vi.fn(async (name: string, options?: FileSystemGetFileOptions) => {
    expect(name).toBe('G2-' + row.id + '.md')
    if (!available && !options?.create) throw new DOMException('missing', 'NotFoundError')
    available = true
    if (kind === 'replaced' && stream.close.mock.calls.length) return { ...file }
    return file
  })
  const dir = {
    queryPermission: async () => (granted ? 'granted' : 'denied'),
    getFileHandle,
  } as unknown as import('../src/vault-directory').FolderHandle
  vi.stubGlobal('navigator', {
    locks: {
      request: (_name: string, _options: unknown, run: (lock: unknown) => unknown) => run(kind === 'busy' ? null : {}),
    },
  })
  try {
    const scope = { settings, active: () => live }
    const plan = await scanDirectory(db, dir, scope)
    expect(file.createWritable).not.toHaveBeenCalled()
    expect(plan.same).toBe(kind === 'same' ? 1 : 0)
    if (kind === 'empty') expect(plan.empty).toBe(1)
    expect(plan.conflicts).toBe(kind === 'conflict' ? 1 : 0)
    if (kind === 'withdraw') granted = false
    if (kind === 'appeared') available = true
    if (kind === 'deleted') await db.vault.delete(row.id)
    const result = copyDirectory(db, plan, scope)
    if (
      [
        'withdraw',
        'inactive',
        'deleted',
        'busy',
        'readback',
        'occupied',
        'beforeWrite',
        'deletedAtClose',
        'afterClose',
        'replaced',
        'quota',
      ].includes(kind)
    )
      await expect(result).rejects.toThrow()
    else expect(await result).toEqual({ written: kind === 'write' ? 1 : 0, skipped: kind === 'appeared' ? 1 : 0 })
    if (['write', 'deletedAtClose', 'afterClose', 'replaced', 'quota'].includes(kind))
      expect(stream.write).toHaveBeenCalledWith(new TextEncoder().encode(text))
    else if (kind !== 'readback' && kind !== 'inactive') expect(stream.write).not.toHaveBeenCalled()
    expect(stream.close).toHaveBeenCalledTimes(
      kind === 'write' || kind === 'readback' || kind === 'afterClose' || kind === 'replaced' ? 1 : 0,
    )
    if (
      kind === 'inactive' ||
      kind === 'occupied' ||
      kind === 'beforeWrite' ||
      kind === 'deletedAtClose' ||
      kind === 'quota'
    )
      expect(stream.abort).toHaveBeenCalledOnce()
  } finally {
    vi.unstubAllGlobals()
  }
})

it.each([
  'save',
  'remove',
  'clear',
  'revoke',
  'stale',
  'clone',
  'rollback',
  'modeChanged',
  'private',
  'denied',
  'reorder',
  'sameSave',
  'duplicateName',
  'duplicateAfter',
] as const)('§220 folder consent %s', async (kind) => {
  const { saveMode, deleteMode, reorderModes } = await import('../src/db')
  const { connectFolder, disconnectFolder } = await import('../src/folder-grants')
  await saveMode(db, { ...mode, noSave: false, vaultAuto: { mode: mode.id, consent: crypto.randomUUID() } })
  const selected = (await db.modes.get(mode.id))!
  if (kind === 'sameSave' || kind === 'duplicateName') {
    if (kind === 'sameSave') await saveMode(db, selected)
    else await saveMode(db, { ...selected, id: 'other', category: '別枠' })
    await expect(
      connectFolder(db, selected, undefined, Object.create({ queryPermission: async () => 'granted' }), owner),
    ).rejects.toThrow()
    expect(await db.folderGrants.count()).toBe(0)
    return
  }
  // Fake IndexedDB copies own data only. No actual directory is accessed.
  const directory = Object.create({ queryPermission: async () => 'granted' })
  await connectFolder(db, selected, undefined, directory, owner)
  const original = await db.folderGrants.get(mode.id)
  if (!original) throw Error()
  expect(original.local).toBe(selected.vaultAuto?.consent)
  expect(original.consent).not.toBe(original.local)
  if (kind === 'duplicateAfter') {
    const other = { ...selected, id: 'other', name: ' ' + selected.name + ' ', category: '別枠' }
    await saveMode(db, other)
    expect(await db.folderGrants.count()).toBe(0)
    await saveMode(db, { ...other, name: '別の名前' })
    expect(await db.folderGrants.count()).toBe(0)
    return
  }
  if (kind === 'save') await saveMode(db, { ...selected, name: '変更' })
  if (kind === 'remove') await deleteMode(db, mode.id)
  if (kind === 'clear') await deleteAllData(db)
  if (kind === 'revoke') await disconnectFolder(db, mode.id, original.consent)
  if (['save', 'remove', 'clear', 'revoke'].includes(kind)) {
    expect(await db.folderGrants.get(mode.id)).toBeUndefined()
    return
  }
  if (kind === 'stale') {
    await expect(connectFolder(db, selected, undefined, directory, owner)).rejects.toThrow()
    await expect(disconnectFolder(db, mode.id, crypto.randomUUID())).rejects.toThrow()
  }
  if (kind === 'clone')
    await expect(
      connectFolder(db, selected, original.consent, Object.assign(directory, { unsupported: () => {} }), owner),
    ).rejects.toThrow()
  if (kind === 'rollback') {
    vi.spyOn(db.folderGrants, 'delete').mockRejectedValueOnce(Error())
    await expect(saveMode(db, { ...selected, name: '変更' })).rejects.toThrow()
    expect((await db.modes.get(mode.id))?.name).toBe(selected.name)
  }
  if (kind === 'modeChanged')
    await expect(connectFolder(db, { ...selected, name: '変更' }, original.consent, directory, owner)).rejects.toThrow()
  if (kind === 'private')
    await expect(
      connectFolder(db, selected, original.consent, directory, {
        ...owner,
        settings: { ...settings, privateMode: true },
      }),
    ).rejects.toThrow()
  if (kind === 'denied') {
    directory.queryPermission = async () => 'denied'
    await expect(connectFolder(db, selected, original.consent, directory, owner)).rejects.toThrow()
  }
  if (kind === 'reorder') await reorderModes(db, [mode.id])
  expect(await db.folderGrants.get(mode.id)).toEqual(original)
})
it.each([
  'verified',
  'githubFailure',
  'permission',
  'conflict',
  'revoke',
  'replaced',
  'inactive',
  'duplicate',
  'changed',
] as const)('§220 automatic folder delivery %s', async (kind) => {
  const { saveEndedVault } = await import('../src/vault')
  const { deliverFolder } = await import('../src/folder-grants')
  const local = { mode: mode.id, consent: crypto.randomUUID() }
  await db.modes.put({ ...mode, noSave: false, vaultAuto: local })
  const stored = {
    mode: mode.id,
    local: local.consent,
    consent: crypto.randomUUID(),
    grantedAt: Date.now(),
    directory: {} as import('../src/vault-directory').FolderHandle,
  }
  await db.folderGrants.add(stored)
  let created = false
  let data = new Uint8Array()
  let closed = false
  let live = true
  const stream = {
    write: vi.fn(async (input: Uint8Array) => {
      data = new Uint8Array(input)
      if (kind === 'revoke') await db.folderGrants.delete(mode.id)
      if (kind === 'inactive') live = false
    }),
    close: vi.fn(async () => {
      closed = true
    }),
    abort: vi.fn(async () => {}),
  }
  const file = {
    isSameEntry: async (other: unknown) => other === file,
    getFile: async () => new File([closed ? data : new Uint8Array()], 'a.md'),
    createWritable: async () => stream,
  }
  const getFileHandle = vi.fn(async (name: string, options?: FileSystemGetFileOptions) => {
    if (options?.create) created = true
    if (!created && kind !== 'conflict') throw new DOMException('', 'NotFoundError')
    return file
  })
  const directory = {
    queryPermission: vi.fn(async () => (kind === 'permission' ? 'prompt' : 'granted')),
    getFileHandle,
  } as unknown as import('../src/vault-directory').FolderHandle
  const grant = { ...stored, directory }
  if (kind === 'duplicate') await saveVault(db, await preview(), owner)
  if (kind === 'replaced') await db.folderGrants.update(mode.id, { consent: crypto.randomUUID() })
  await db.vault.add({
    id: crypto.randomUUID(),
    sessionId: 'other',
    created: 1,
    speech: '別の会話',
    incomplete: false,
  })
  vi.stubGlobal('navigator', {
    locks: { request: (_name: string, _options: unknown, run: (lock: unknown) => unknown) => run({}) },
  })
  try {
    const scope = { settings, active: () => live }
    const saving = saveEndedVault(
      db,
      id,
      local,
      scope,
      async (note) => {
        if (kind === 'changed' && note) await db.vault.update(note.id, { speech: '変更済み' })
        await deliverFolder(db, id, grant, note, scope)
      },
      kind === 'githubFailure'
        ? async () => {
            throw Error('remote status write failed')
          }
        : undefined,
    )
    if (kind === 'githubFailure') await expect(saving).rejects.toThrow()
    else await saving
    const sessionRow = await db.sessions.get(id)
    expect(sessionRow?.vaultOutcome).toBe(kind === 'duplicate' ? 'duplicate' : 'saved')
    expect(sessionRow?.folderOutcome).toBe(
      {
        verified: 'verified',
        githubFailure: 'verified',
        permission: 'permission',
        conflict: 'conflict',
        revoke: 'unconfirmed',
        inactive: 'unconfirmed',
        changed: 'unconfirmed',
        replaced: 'skipped',
        duplicate: 'skipped',
      }[kind],
    )
    expect(stream.close).toHaveBeenCalledTimes(kind === 'verified' || kind === 'githubFailure' ? 1 : 0)
    if (kind === 'verified' || kind === 'githubFailure') {
      const row = await db.vault.where('sessionId').equals(id).first()
      if (!row) throw Error()
      expect(new TextDecoder().decode(data)).toBe(vaultMarkdown(row, settings))
      expect(getFileHandle.mock.calls.every(([name]) => name === 'G2-' + row.id + '.md')).toBe(true)
    }
    if (kind === 'inactive' || kind === 'revoke') expect(stream.abort).toHaveBeenCalledOnce()
    if (kind === 'replaced' || kind === 'duplicate' || kind === 'permission' || kind === 'changed')
      expect(getFileHandle).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }
})
