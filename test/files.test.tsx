// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { expect, it, vi } from 'vitest'
import { AppDB, deleteAllData } from '../src/db'
import { changeFile, fileBody, fileLimit, importText, library, textProblem } from '../src/files'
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
    expect(await library(db)).toEqual({ generation: 'before', items: [] })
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
