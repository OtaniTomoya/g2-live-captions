// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { expect, it, vi } from 'vitest'
import { AppDB, deleteAllData } from '../src/db'
import { changeFile, changeFileFolder, fileBody, library, modeLibrary, setReference } from '../src/files'
import { $, click, harness, input, ion, settle, top } from './helpers/ui'

const active = () => true
const el = (name: string) => $('[data-testid=file-' + name + ']')
const create = { type: 'save', before: null, name: '資料Ａ' } as const
it('§81 migrates a v13 library without assigning a conversation folder or touching bodies', async () => {
  const name = crypto.randomUUID()
  const old = new Dexie(name)
  old.version(13).stores({
    files: 'id',
    fileBodies: 'id',
    folders: 'id,&key',
    modeFiles: '[modeId+fileId],modeId,fileId',
    noteEpoch: 'id',
  })
  await old.table('noteEpoch').add({ id: 'current', token: 'old' })
  await old.table('files').add({ id: 'a', title: '資料', bytes: 3, createdAt: 1 })
  await old.table('fileBodies').add({ id: 'a', body: '例' })
  await old.table('folders').add({ id: 'b', key: '資料a', name: '資料Ａ' })
  await old.table('modeFiles').add({ modeId: 'lecture', fileId: 'a' })
  old.close()
  const db = new AppDB(name)
  try {
    expect(await library(db)).toMatchObject({ generation: 'old', folders: [], items: [{ id: 'a' }] })
    expect(await changeFileFolder(db, 'old', create, active)).toBe('saved')
    const { items, folders } = await library(db)
    expect(items[0]?.folderId).toBeUndefined()
    expect(await changeFileFolder(db, 'old', { type: 'move', rows: items, destination: folders[0]! }, active)).toBe(
      'saved',
    )
    expect((await fileBody(db, 'a'))?.file.folderId).toBe(folders[0]!.id)
    expect(await changeFileFolder(db, 'old', { type: 'delete', before: folders[0]! }, active)).toBe('saved')
    expect((await fileBody(db, 'a'))?.file.folderId).toBeUndefined()
    expect((await fileBody(db, 'a'))?.body).toBe('例')
    expect(await db.modeFiles.count()).toBe(1)
    expect(await db.folders.count()).toBe(1)
  } finally {
    await db.delete()
  }
})
it('§81 protects duplicate titles and mode links during concurrent moves, expiry and erasure', async () => {
  const { db } = await harness()
  const { generation: g } = await library(db)
  for (const body of ['合成一', '合成二']) await changeFile(db, g, { title: '同じ資料名', body }, active)
  await changeFileFolder(db, g, create, active)
  const { folders, items } = await library(db)
  const destination = folders[0]!
  const first = items[0]!
  const second = items[1]!
  expect(await setReference(db, g, 'lecture', first.id, true, active)).toBe('saved')
  const move = { type: 'move', rows: items, destination } as const
  let check = 0
  await expect(changeFileFolder(db, g, move, () => ++check === 1)).rejects.toThrow()
  expect((await library(db)).items.every((f) => !f.folderId)).toBe(true)
  expect(await changeFileFolder(db, g, { ...move, rows: [first] }, active)).toBe('saved')
  expect(await changeFileFolder(db, g, move, active)).toBe('changed')
  expect((await db.files.get(second.id))?.folderId).toBeUndefined()
  expect((await modeLibrary(db, 'lecture'))?.selected.has(first.id)).toBe(true)
  expect(await changeFileFolder(db, g, { ...create, before: destination, name: '更新' }, active)).toBe('saved')
  expect(await changeFileFolder(db, g, { type: 'delete', before: destination }, active)).toBe('changed')
  expect(await changeFile(db, g, { title: '古い選択', body: '内容', folder: destination }, active)).toBe('changed')
  await deleteAllData(db)
  expect(await db.fileFolders.count()).toBe(0)
  expect(await changeFileFolder(db, g, create, active)).toBe('changed')
})
it('§81 filters a thousand documents by folder and title without loading bodies', async () => {
  const h = await harness()
  await h.db.files.bulkAdd(
    Array.from({ length: 1000 }, (_, i) => ({ id: String(i), title: '資料' + i, bytes: 3, createdAt: i })),
  )
  const read = vi.spyOn(h.db.fileBodies, 'get')
  h.env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=files-open]'))
  await vi.waitFor(() => expect(el('paste')).toBeTruthy())
  expect(top().querySelectorAll('[data-testid=file-row]')).toHaveLength(30)
  await click(el('folder-new'))
  await input(el('folder-name'), '整理')
  await click(el('folder-save'))
  await vi.waitFor(() => expect(top().textContent).toContain('整理'))
  const folder = (await h.db.fileFolders.toArray())[0]!
  await ion(el('folder-filter'), 'ionChange', { value: folder.id })
  expect(top().querySelectorAll('[data-testid=file-row]')).toHaveLength(0)
  await h.db.files.update('1', { folderId: folder.id })
  await h.db.files.update('12', { folderId: folder.id })
  await vi.waitFor(() => expect(top().querySelectorAll('[data-testid=file-row]')).toHaveLength(2))
  await input(el('query'), '資料12')
  expect(top().querySelectorAll('[data-testid=file-row]')).toHaveLength(1)
  expect(read).not.toHaveBeenCalled()
})
it.each(['rename', 'delete', 'replace', 'erase'] as const)(
  '§81 refuses stale destination after %s without writing a new document',
  async (why) => {
    const { db } = await harness()
    const { generation: g } = await library(db)
    await changeFile(db, g, { title: '既存', body: '既存の本文' }, active)
    expect(await changeFileFolder(db, g, create, active)).toBe('saved')
    const { folders, items } = await library(db)
    const before = folders[0]!
    if (why === 'rename')
      expect(await changeFileFolder(db, g, { ...create, before, name: '別名' }, active)).toBe('saved')
    else if (why === 'erase') await deleteAllData(db)
    else {
      expect(await changeFileFolder(db, g, { type: 'delete', before }, active)).toBe('saved')
      if (why === 'replace') expect(await changeFileFolder(db, g, create, active)).toBe('saved')
    }
    expect(await changeFileFolder(db, g, { type: 'move', destination: before, rows: items }, active)).toBe('changed')
    expect(await changeFile(db, g, { folder: before, title: '追加分', body: '新しい本文' }, active)).toBe('changed')
    expect(await db.files.count()).toBe(why === 'erase' ? 0 : 1)
    expect(await db.fileBodies.count()).toBe(why === 'erase' ? 0 : 1)
    expect((await db.files.get(items[0]!.id))?.folderId).toBeUndefined()
  },
)
it('§81 rejects reserved and empty names and normalized duplicates without changing the original', async () => {
  const { db } = await harness()
  const { generation: g } = await library(db)
  for (const name of ['未分類', 'すべて', 'す\u200bべて', '\u2800', 'a'.repeat(81), '不正\u202e名']) {
    expect(await changeFileFolder(db, g, { ...create, name }, active)).toBe('invalid')
  }
  const results = await Promise.all(
    ['資料Ａ', ' 資料a '].map((name) => changeFileFolder(db, g, { ...create, name }, active)),
  )
  expect(results.sort()).toEqual(['duplicate', 'saved'])
  expect(await db.fileFolders.count()).toBe(1)
})
it('§81 refuses a folder change while a full erase is pending', async () => {
  const { db } = await harness()
  const { generation: g } = await library(db)
  await db.deletion.put({ scope: 'all', id: 'wipe' })
  expect(await changeFileFolder(db, g, create, active)).toBe('changed')
  expect(await db.fileFolders.count()).toBe(0)
})
it('§81 moves selected rows, renames and confirms removal without losing documents', async () => {
  const { db, env, overlays } = await harness()
  const { generation: g } = await library(db)
  await changeFileFolder(db, g, create, active)
  for (const title of ['第一', '第二']) await changeFile(db, g, { title, body: '内容' }, active)
  const folder = (await db.fileFolders.toArray())[0]!
  env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=files-open]'))
  await vi.waitFor(() => expect(el('select')).toBeTruthy())
  await click(el('select'))
  for (const row of top().querySelectorAll<HTMLElement>('[data-testid=file-row]')) await click(row)
  overlays.chooseAnswers.push(folder.id)
  await click(el('move'))
  await vi.waitFor(async () => expect(await db.files.where({ folderId: folder.id }).count()).toBe(2))
  await ion(el('folder-filter'), 'ionChange', { value: folder.id })
  await click(el('folder-rename'))
  await input(el('folder-name'), '改名後')
  await click(el('folder-save'))
  await vi.waitFor(() => expect(el('row').textContent).toContain('改名後'))
  overlays.confirmAnswers.push(false, true)
  await click(el('folder-delete'))
  expect(await db.fileFolders.count()).toBe(1)
  await click(el('folder-delete'))
  await vi.waitFor(() => expect(el('row').textContent).toContain('未分類'))
  expect(await db.fileBodies.count()).toBe(2)
})
it('§81 isolates import controls from disabled Ionic list items and rejects a stale preview folder', async () => {
  const { env, db } = await harness()
  const { generation: g } = await library(db)
  await changeFileFolder(db, g, create, active)
  const before = (await db.fileFolders.toArray())[0]!
  env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=files-open]'))
  await vi.waitFor(() => expect(el('paste')).toBeTruthy())
  await ion(el('folder-filter'), 'ionChange', { value: before.id })
  const list = el('paste').closest('ion-list')
  await click(el('paste'))
  expect(el('name').closest('ion-list')).not.toBe(list)
  await input(el('name'), '合成資料')
  await input(el('body'), '本文')
  await changeFileFolder(db, g, { ...create, before, name: '別名' }, active)
  await vi.waitFor(() => expect(top().textContent).toContain('保存先が変更されました'))
  await ion(el('folder-target'), 'ionChange', { value: 'none' })
  await click(el('save'))
  await vi.waitFor(() => expect(el('row').textContent).toContain('合成資料'))
  expect((await db.files.toArray())[0]?.folderId).toBeUndefined()
})
it('§81 combines mode filters and updates membership from details without removing the reference', async () => {
  const { env, db, overlays } = await harness()
  const { generation: g } = await library(db)
  await changeFileFolder(db, g, create, active)
  const folder = (await db.fileFolders.toArray())[0]!
  await changeFile(db, g, { title: '講義', body: '例', folder }, active)
  const id = (await db.files.toArray())[0]!.id
  await setReference(db, g, 'conversation', id, true, active)
  await changeFile(db, g, { title: '講義', body: '別' }, active)
  env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid=nav-modes]'))
  await click($('[data-mode="conversation"]'))
  await click($('[data-testid=mode-files]'))
  await vi.waitFor(() => expect(el('folder-filter')).toBeTruthy())
  await ion(el('folder-filter'), 'ionChange', { value: folder.id })
  await input($('[data-testid=reference-query]'), '講')
  expect(top().querySelectorAll('[data-reference]')).toHaveLength(1)
  await click($('[data-testid=reference-view]'))
  await vi.waitFor(() => expect(el('move')).toBeTruthy())
  overlays.chooseAnswers.push('none')
  await click(el('move'))
  await vi.waitFor(async () => expect((await db.files.get(id))?.folderId).toBeUndefined())
  expect((await modeLibrary(db, 'conversation'))?.selected.has(id)).toBe(true)
})
it('§81 does not leave rename controls targeting a different folder after switching filters', async () => {
  const { env, db } = await harness()
  const { generation: g } = await library(db)
  await changeFileFolder(db, g, create, active)
  const before = (await db.fileFolders.toArray())[0]!
  env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=files-open]'))
  await vi.waitFor(() => expect(el('paste')).toBeTruthy())
  await ion(el('folder-filter'), 'ionChange', { value: before.id })
  await click(el('folder-rename'))
  await input(el('folder-name'), '別の名前')
  await ion(el('folder-filter'), 'ionChange', { value: 'none' })
  expect(top().querySelector('[data-testid=file-folder-save]')).toBeNull()
  expect(await db.fileFolders.get(before.id)).toEqual(before)
})
it.each(['delete', 'select'])('§81 detects another move during %s even in all documents', async (action) => {
  const { env, db, overlays } = await harness()
  const { generation: g } = await library(db)
  await changeFileFolder(db, g, create, active)
  const folder = (await db.fileFolders.toArray())[0]!
  await changeFile(db, g, { title: '資料', body: '合成' }, active)
  const file = (await db.files.toArray())[0]!
  await setReference(db, g, 'conversation', file.id, true, active)
  env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=files-open]'))
  await vi.waitFor(() => expect(el('row')).toBeTruthy())
  const move = () => db.files.update(file.id, { folderId: folder.id })
  if (action === 'select') {
    await click(el('select'))
    await click(el('row'))
    await move()
    await vi.waitFor(() => expect(top().textContent).toContain('選択をキャンセル'))
    expect(top().querySelector('[data-testid=file-move]')).toBeNull()
  } else {
    await click(el('row'))
    await vi.waitFor(() => expect(el('delete')).toBeTruthy())
    vi.spyOn(overlays, 'confirm').mockImplementationOnce(async () => {
      await move()
      return true
    })
    await click(el('delete'))
    await vi.waitFor(() => expect(overlays.toasts.map((t) => t.message).join(' ')).toContain('記録が変更'))
  }
  expect((await fileBody(db, file.id))?.body).toBe('合成')
  expect(await db.modeFiles.count()).toBe(1)
})
