// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { expect, it, vi } from 'vitest'
import { AppDB, deleteAllData } from '../src/db'
import {
  changeFile,
  fileBody,
  fileLimit,
  importText,
  library,
  modeLibrary,
  setReference,
  textProblem,
} from '../src/files'
import { pagesOf } from '../src/ui/files'
import { $, click, disabled, harness, input, settle, top } from './helpers/ui'

const active = () => true
const sample = { title: '資料Ａ', body: '<img src="invalid">\r\n=2+3,例' }
const el = (name: string) => $('[data-testid=file-' + name + ']')
const press = (name: string) => click(el(name))
async function open() {
  const h = await harness()
  h.env.nav.selectTab('sessions')
  await settle()
  await click($('[data-testid=files-open]'))
  await vi.waitFor(() => expect(el('paste')).toBeTruthy())
  return h
}
function pick(file: File) {
  const picker = el('input')
  Object.defineProperty(picker, 'files', { configurable: true, value: [file] })
  picker.dispatchEvent(new Event('change', { bubbles: true }))
}
it('upgrades v9, reads metadata separately, protects both tables and invalidates stale imports', async () => {
  const name = crypto.randomUUID()
  const old = new Dexie(name)
  old.version(9).stores({ notes: 'id', noteEpoch: 'id' })
  await old.table('noteEpoch').put({ id: 'current', token: 'before' })
  old.close()
  const db = new AppDB(name)
  try {
    expect(await library(db)).toEqual({ generation: 'before', folders: [], items: [] })
    let checks = 0
    await expect(changeFile(db, 'before', sample, () => ++checks === 1)).rejects.toThrow()
    expect(await db.files.count()).toBe(0)
    expect(await db.fileBodies.count()).toBe(0)
    expect(await changeFile(db, 'before', sample, active)).toBe('saved')
    const [f] = (await library(db)).items
    expect(f).not.toHaveProperty('body')
    expect((await fileBody(db, f!.id))?.body).toBe(sample.body)
    await db.deletion.put({ scope: 'all', id: 'wipe' })
    await expect(library(db)).rejects.toThrow()
    await expect(fileBody(db, f!.id)).rejects.toThrow()
    await deleteAllData(db, [], 'wipe')
    expect(await changeFile(db, 'before', sample, active)).toBe('changed')
    expect(await db.files.count()).toBe(0)
    expect(await db.fileBodies.count()).toBe(0)
  } finally {
    await db.delete()
  }
})
it('checks byte limits before reads and rejects malformed UTF-8 or hidden content', async () => {
  const signal = new AbortController().signal
  const file = new File(['a'.repeat(fileLimit + 1)], 'large.txt')
  const read = vi.spyOn(file, 'arrayBuffer')
  await expect(importText(file, signal)).rejects.toThrow()
  expect(read).not.toHaveBeenCalled()
  expect(textProblem('😀'.repeat(fileLimit / 4))).toBe('')
  expect(textProblem('😀'.repeat(fileLimit / 4) + 'a')).toBeTruthy()
  for (const invalid of ['\n\t\u200b', 'a\u0000', '\u202etest', '\ud800']) expect(textProblem(invalid)).toBeTruthy()
  await expect(importText(new File([new Uint8Array([0xff])], 'test.csv'), signal)).rejects.toThrow()
  await expect(importText(new File(['test'], 'test.txt.html'), signal)).rejects.toThrow()
  expect(await importText(new File(['\ufeff題\t名'], '例.MD'), signal)).toEqual({ title: '例.MD', body: '題\t名' })
})
it('previews inert text before saving, filters, opens and removes only after confirmation', async () => {
  const { db, overlays } = await open()
  pick(new File([sample.body], '資料Ａ.csv'))
  await vi.waitFor(() => expect(el('text').textContent).toContain('=2+3'))
  expect(el('text').querySelector('img')).toBeNull()
  expect(await db.files.count()).toBe(0)
  await input(el('name'), sample.title)
  await press('save')
  await vi.waitFor(() => expect(el('row').textContent).toContain('資料Ａ'))
  await input(el('query'), '別名')
  expect(top().textContent).toContain('該当する資料がありません')
  await input(el('query'), '資料a')
  await press('row')
  await vi.waitFor(() => expect(el('text').textContent).toContain('=2+3'))
  overlays.confirmAnswers.push(false, true)
  await press('delete')
  expect(await db.files.count()).toBe(1)
  await press('delete')
  await vi.waitFor(() => expect(top().textContent).toContain('該当する資料がありません'))
  expect(await db.fileBodies.count()).toBe(0)
})
it('validates paste, pages without splitting surrogate pairs and drops an import on erase', async () => {
  const { db } = await open()
  await press('paste')
  expect(disabled(el('save'))).toBe(true)
  await input(el('name'), '仮')
  await input(el('body'), '文'.repeat(1999) + '😀終')
  await press('save')
  await vi.waitFor(() => expect(el('row')).toBeTruthy())
  await press('row')
  await vi.waitFor(() => expect(el('text').textContent).toMatch(/😀$/))
  await press('next')
  expect(el('text').textContent).toBe('終')
  await deleteAllData(db)
  await vi.waitFor(() => expect(top().textContent).toContain('この資料は削除されました'))
})
it('ignores a late file read after pagehide', async () => {
  const { db } = await open()
  const file = new File(['late'], 'test.txt')
  let finish!: (b: ArrayBuffer) => void
  vi.spyOn(file, 'arrayBuffer').mockReturnValue(
    new Promise((resolve) => {
      finish = resolve
    }),
  )
  pick(file)
  await settle()
  expect(top().textContent).toContain('読み込み中')
  window.dispatchEvent(new Event('pagehide'))
  await settle()
  finish(new TextEncoder().encode('late').buffer)
  window.dispatchEvent(new Event('pageshow'))
  await vi.waitFor(() => expect(el('paste')).toBeTruthy())
  expect(top().querySelector('[data-testid=file-save]')).toBeNull()
  expect(await db.files.count()).toBe(0)
})

it.each(['before', 'after'])('keeps the same picker when OS sends change %s visibility returns', async (order) => {
  const { db } = await open()
  const picker = el('input')
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  const file = new File(['資料の内容'], '資料.txt')
  const read = vi.spyOn(file, 'arrayBuffer')
  const deliver = () => {
    Object.defineProperty(picker, 'files', { configurable: true, value: [file] })
    picker.dispatchEvent(new Event('change', { bubbles: true }))
  }
  try {
    document.dispatchEvent(new Event('visibilitychange'))
    await settle()
    if (order === 'before') deliver()
    await settle()
    expect(read).not.toHaveBeenCalled()
    hidden.mockReturnValue(false)
    document.dispatchEvent(new Event('visibilitychange'))
    if (order === 'after') {
      await vi.waitFor(() => expect(el('paste')).toBeTruthy())
      deliver()
    }
    await vi.waitFor(() => expect(el('text').textContent).toBe('資料の内容'))
    expect(read).toHaveBeenCalledOnce()
    expect(await db.files.count()).toBe(0)
  } finally {
    hidden.mockRestore()
  }
})
it('restores the page across tabs, with no stale content on deletion', async () => {
  const { env, db } = await open()
  await changeFile(db, '', { ...sample, body: 'あ'.repeat(2000) + '次ページ' }, active)
  await vi.waitFor(() => expect(el('row')).toBeTruthy())
  await press('row')
  await vi.waitFor(() => expect(el('next')).toBeTruthy())
  await press('next')
  expect(el('text').textContent).toBe('次ページ')
  env.nav.selectTab('home')
  await settle()
  env.nav.selectTab('sessions')
  await vi.waitFor(() => expect(el('text').textContent).toBe('次ページ'))
  await deleteAllData(db)
  await vi.waitFor(() => expect(top().textContent).toContain('削除されました'))
  expect(top().textContent).not.toContain('次ページ')
})
it.each(['か\u3099', '👩‍💻'])('keeps %s together at page boundaries', async (cluster) => {
  await open()
  pick(new File(['あ'.repeat(1999) + cluster + '終'], 'test.txt'))
  await vi.waitFor(() => expect(el('next')).toBeTruthy())
  expect(el('text').textContent?.endsWith('あ')).toBe(true)
  await press('next')
  expect(el('text').textContent).toBe(cluster + '終')
})
it('bounds a pathological grapheme without losing text', () => {
  const text = 'か' + '\u3099'.repeat(5000) + '終'
  const pages = pagesOf(text)
  expect(pages.join('')).toBe(text)
  expect(pages.every((p) => Array.from(p).length <= 2000)).toBe(true)
})
it.each(['wipe', 'switch', 'pagehide'])('does not read a queued file after %s', async (reason) => {
  const { env, db } = await open()
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  const file = new File(['消去'], 'old.txt')
  const read = vi.spyOn(file, 'arrayBuffer')
  try {
    document.dispatchEvent(new Event('visibilitychange'))
    await settle()
    pick(file)
    await settle()
    if (reason === 'wipe') await deleteAllData(db)
    if (reason === 'switch') {
      env.nav.selectTab('home')
      await settle()
      env.nav.selectTab('sessions')
    }
    if (reason === 'pagehide') window.dispatchEvent(new Event('pagehide'))
    hidden.mockReturnValue(false)
    window.dispatchEvent(new Event('pageshow'))
    await vi.waitFor(() => expect(el('paste')).toBeTruthy())
    expect(read).not.toHaveBeenCalled()
  } finally {
    hidden.mockRestore()
  }
})

async function references() {
  const h = await harness()
  const { db } = h
  const { generation } = await library(db)
  for (let i = 0; i < 6; i++) await changeFile(db, generation, { title: '資料' + i, body: '本文' + i }, active)
  const ids = (await library(db)).items.map((f) => f.id)
  const link = (i: number, add = true, mode = 'conversation') =>
    setReference(db, generation, mode, ids[i]!, add, active)
  return { ...h, generation, ids, link }
}
it('serializes competing fifth references and rejects stale or expired edits', async () => {
  const { db, ids, link, generation } = await references()
  let n = 0
  await expect(setReference(db, generation, 'conversation', ids[0]!, true, () => ++n === 1)).rejects.toThrow()
  expect(await db.modeFiles.count()).toBe(0)
  for (let i = 0; i < 4; i++) expect(await link(i)).toBe('saved')
  expect((await Promise.all([link(4), link(5)])).sort()).toEqual(['changed', 'saved'])
  expect((await modeLibrary(db, 'conversation'))?.selected.size).toBe(5)
  expect(await link(0)).toBe('changed')
  expect(await link(0, false)).toBe('saved')
  expect(await link(0, false)).toBe('changed')
  expect(await fileBody(db, ids[0]!)).toBeTruthy()
  await db.deletion.put({ scope: 'all', id: 'wipe' })
  expect(await link(0)).toBe('changed')
  await deleteAllData(db, [], 'wipe')
  expect(await db.modeFiles.count()).toBe(0)
})
it('removes only affected pairs atomically with their mode or source', async () => {
  const { db, store, ids, link, generation } = await references()
  const copy = { ...store.get().modes[0]!, id: 'copy', builtin: false }
  await link(0)
  await store.saveMode(copy)
  expect((await modeLibrary(db, 'copy'))?.selected.size).toBe(0)
  await link(0, true, 'copy')
  await link(1, true, 'copy')
  let n = 0
  const original = (await db.files.get(ids[0]!))!
  await expect(changeFile(db, generation, original, () => ++n === 1)).rejects.toThrow()
  expect(await db.modeFiles.count()).toBe(3)
  expect(await changeFile(db, generation, original, active)).toBe('saved')
  expect(await link(0)).toBe('changed')
  expect(await db.modeFiles.toArray()).toEqual([{ modeId: 'copy', fileId: ids[1] }])
  vi.spyOn(db.modes, 'count').mockRejectedValueOnce(new Error())
  await expect(store.deleteMode('copy')).rejects.toThrow()
  expect(await db.modeFiles.count()).toBe(1)
  await store.deleteMode('copy')
  expect(await db.modeFiles.count()).toBe(0)
  expect(await link(1, true, 'copy')).toBe('changed')
  expect(await fileBody(db, ids[1]!)).toBeTruthy()
})
it('edits a saved mode immediately, filters and inspects files, keeps removal available at capacity', async () => {
  const { env, db, ids, link } = await references()
  for (let i = 0; i < 4; i++) await link(i)
  env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid=nav-modes]'))
  await click($('[data-mode="conversation"]'))
  await click($('[data-testid=mode-files]'))
  const button = (i: number) => $('[data-reference="' + ids[i] + '"]')
  await vi.waitFor(() => expect(button(4).textContent).toBe('追加'))
  await click(button(4))
  await vi.waitFor(() => expect(disabled(button(5))).toBe(true))
  expect(disabled(button(4))).toBe(false)
  await click(button(4))
  await vi.waitFor(() => expect(disabled(button(5))).toBe(false))
  expect(await db.modeFiles.count()).toBe(4)
  await input($('[data-testid=reference-query]'), '資料2')
  expect(top().querySelectorAll('[data-reference]')).toHaveLength(1)
  await click($('[data-testid=reference-view]'))
  await vi.waitFor(() => expect(top().textContent).toContain('本文2'))
})
it('identifies the last inspected file by ID when a matching newer file shifts its position', async () => {
  const { env, db } = await harness()
  const time = Date.UTC(2026, 0, 1)
  const item = { id: 'A', title: '同じ名前', bytes: 1, createdAt: time }
  await db.files.add(item)
  await db.fileBodies.add({ id: 'A', body: 'A' })
  env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid=nav-modes]'))
  await click($('[data-mode="conversation"]'))
  await click($('[data-testid=mode-files]'))
  await vi.waitFor(() => expect($('[data-testid=reference-view]')).toBeTruthy())
  await click($('[data-testid=reference-view]'))
  await vi.waitFor(() => expect(el('text').textContent).toContain('A'))
  await db.fileBodies.add({ id: 'B', body: 'B' })
  await db.files.add({ ...item, id: 'B', createdAt: time + 1 })
  env.nav.pop()
  await vi.waitFor(() => expect(top().querySelector('[data-reference]')?.getAttribute('data-reference')).toBe('B'))
  const row = (id: string) => $('[data-reference="' + id + '"]').closest('ion-item')!
  expect(row('B').textContent).not.toContain('直前に開いた資料')
  expect(row('A').textContent).toContain('直前に開いた資料')
  await click($('[data-reference=A]'))
  await vi.waitFor(async () => expect(await db.modeFiles.toArray()).toEqual([{ modeId: 'conversation', fileId: 'A' }]))
})

it('§66 imports from Memory and rejects an old picker after visiting Conversations', async () => {
  const h = await harness()
  h.env.nav.selectTab('memory')
  await settle()
  await click($('[data-testid=memory-files]'))
  await vi.waitFor(() => expect(el('paste')).toBeTruthy())
  const old = el('input')
  h.env.nav.selectTab('sessions')
  await settle()
  h.env.nav.selectTab('memory')
  await vi.waitFor(() => expect(el('input')).not.toBe(old))
  const stale = new File(['old'], 'old.txt')
  const read = vi.spyOn(stale, 'arrayBuffer')
  Object.defineProperty(old, 'files', { value: [stale] })
  old.dispatchEvent(new Event('change', { bubbles: true }))
  await settle()
  expect(read).not.toHaveBeenCalled()
  pick(new File(['新しい資料'], '資料.txt'))
  await vi.waitFor(() => expect(el('text').textContent).toBe('新しい資料'))
})
