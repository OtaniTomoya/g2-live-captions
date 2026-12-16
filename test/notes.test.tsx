// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { expect, it, vi } from 'vitest'
import { AppDB, deleteAllData } from '../src/db'
import { noteFields, noteSnapshot, writeNote } from '../src/notes'
import { $, click, disabled, harness, input, ion, settle, top } from './helpers/ui'

const readNotes = async (db: AppDB) => (await noteSnapshot(db)).rows
const fields = { title: '関心事', body: '文章\n二行目' }
const active = () => true
const el = (name: string) => $('[data-testid=' + name + ']')
const press = (name: string) => click(el(name))
async function open() {
  const h = await harness()
  h.env.nav.selectTab('sessions')
  await settle()
  await press('notes-open')
  await vi.waitFor(() => expect(el('note-add')).toBeTruthy())
  return h
}
it('preserves v8 records and clears all notes during full erase', async () => {
  const name = crypto.randomUUID()
  const old = new Dexie(name)
  old.version(8).stores({ places: 'sessionId', placeConsent: 'id' })
  await old.table('places').put({ sessionId: 's', kind: 'label', label: '場所', version: '1' })
  old.close()
  const db = new AppDB(name)
  try {
    expect(await readNotes(db)).toEqual([])
    expect((await db.places.get('s'))?.kind).toBe('label')
    for (const kind of ['self', 'topic', 'note'] as const)
      expect(await writeNote(db, kind, undefined, fields, active, '')).toBe('saved')
    expect(await readNotes(db)).toHaveLength(3)
    await db.deletion.put({ scope: 'all', id: 'wipe' })
    await expect(readNotes(db)).rejects.toThrow()
    expect(await writeNote(db, 'topic', undefined, fields, active, '')).toBe('changed')
    await deleteAllData(db, [], 'wipe')
    expect(await readNotes(db)).toEqual([])
  } finally {
    await db.delete()
  }
})
it('handles title and body boundaries, line endings, invisible and directional controls', () => {
  expect(noteFields.parse({ title: 'あ'.repeat(80), body: '一\r\n二' }).body).toBe('一\n二')
  expect(noteFields.safeParse({ ...fields, body: '😀'.repeat(4000) }).success).toBe(true)
  for (const body of ['😀'.repeat(4001), '\u200b\n', 'a\u202eb', 'a\u0000b'])
    expect(noteFields.safeParse({ ...fields, body }).success).toBe(false)
  for (const title of ['あ'.repeat(81), '\n', '　', '\u200b'])
    expect(noteFields.safeParse({ ...fields, title }).success).toBe(false)
})
it('rejects duplicate profiles, stale writes, re-creation and expired screens', async () => {
  const { db } = await harness()
  const create = () => writeNote(db, 'self', undefined, fields, active, '')
  expect(await Promise.all([create(), create()])).toEqual(['saved', 'changed'])
  const [base] = await readNotes(db)
  expect(base?.title).toBe('自己紹介')
  let count = 0
  await expect(writeNote(db, 'self', base, null, () => ++count === 1, '')).rejects.toThrow()
  expect(await writeNote(db, 'self', base, null, () => false, '')).toBe('expired')
  expect(await writeNote(db, 'self', base, null, active, '')).toBe('saved')
  await create()
  expect(await writeNote(db, 'self', base, fields, active, '')).toBe('changed')
  expect(await writeNote(db, 'self', base, null, active, '')).toBe('changed')
  expect(await readNotes(db)).toHaveLength(1)
})
it('edits the profile by topic and searches separate multiline notes, confirms removal', async () => {
  const { db, overlays } = await open()
  await press('self-add')
  expect(disabled(el('note-save'))).toBe(true)
  await input(el('note-body'), '自分のこと')
  await press('note-save')
  await vi.waitFor(() => expect(top().textContent).toContain('自分のこと'))
  await press('note-add')
  await input(el('note-title'), '目標')
  await input(el('note-body'), '毎日歩く')
  await press('note-save')
  await vi.waitFor(() => expect(top().textContent).toContain('プロフィール（2）'))
  await input(el('notes-query'), '目標')
  await press('note-row')
  await input(el('note-body'), '週に三回歩く')
  await press('note-save')
  await vi.waitFor(() => expect(top().textContent).toContain('週に三回歩く'))
  await ion(el('notes-tab'), 'ionChange', { value: 'note' })
  expect(top().textContent).not.toContain('自分のこと')
  await press('note-add')
  await input(el('note-title'), '読書')
  await input(el('note-body'), 'ＡＢＣ\n続き')
  await press('note-save')
  await vi.waitFor(() => expect(top().textContent).toContain('ノート（1）'))
  await input(el('notes-query'), 'なし')
  expect(top().textContent).not.toContain('読書')
  await input(el('notes-query'), 'abc')
  expect(el('note-row').textContent).toContain('続き')
  await press('note-row')
  overlays.confirmAnswers.push(false, true)
  await press('note-delete')
  expect(await readNotes(db)).toHaveLength(3)
  await press('note-delete')
  await vi.waitFor(() => expect(top().textContent).toContain('ノート（0）'))
  expect(await readNotes(db)).toHaveLength(2)
})
it('blocks late delete after a tab round trip and reports a conflicting edit', async () => {
  const { db, env, overlays } = await open()
  await writeNote(db, 'topic', undefined, fields, active, '')
  await vi.waitFor(() => expect(el('note-row')).toBeTruthy())
  await press('note-row')
  vi.spyOn(overlays, 'confirm').mockImplementationOnce(async () => {
    env.nav.selectTab('home')
    await settle()
    env.nav.selectTab('sessions')
    await settle()
    return true
  })
  await press('note-delete')
  expect(await readNotes(db)).toHaveLength(1)
  const [before] = await readNotes(db)
  await writeNote(db, 'topic', before, { ...fields, body: '変更後' }, active, '')
  await vi.waitFor(() => expect(top().textContent).toContain('別の画面'))
  expect(disabled(el('note-save'))).toBe(true)
  await press('note-cancel')
  expect(top().textContent).toContain('変更後')
})
it('hides stale results on read failure, retries and handles page return', async () => {
  const { db } = await open()
  await writeNote(db, 'topic', undefined, fields, active, '')
  await vi.waitFor(() => expect(top().textContent).toContain('関心事'))
  window.dispatchEvent(new Event('pagehide'))
  await settle()
  expect(top().textContent).not.toContain('関心事')
  vi.spyOn(db.notes, 'toArray').mockRejectedValueOnce(new Error('private'))
  window.dispatchEvent(new Event('pageshow'))
  await vi.waitFor(() => expect(top().textContent).toContain('記録を読み込めません'))
  expect(top().textContent).not.toContain('private')
  await click([...top().querySelectorAll<HTMLElement>('ion-button')].find((e) => e.textContent === '再試行')!)
  await vi.waitFor(() => expect(top().textContent).toContain('関心事'))
})
it.each(['new', 'edit', 'query'])('forgets %s after a background full erase', async (mode) => {
  const { db } = await open()
  await writeNote(db, 'topic', undefined, fields, active, '')
  await vi.waitFor(() => expect(el('note-row')).toBeTruthy())
  await input(el('notes-query'), '関心')
  if (mode === 'query') {
    await input(el('notes-query'), '非該当')
    expect(top().textContent).toContain('該当する記録はありません')
  }
  if (mode !== 'query') {
    await press(mode === 'edit' ? 'note-row' : 'note-add')
    await input(el('note-body'), '未保存の内容')
  }
  window.dispatchEvent(new Event('pagehide'))
  await settle()
  await deleteAllData(db)
  window.dispatchEvent(new Event('pageshow'))
  await vi.waitFor(() => expect(el('notes-query')).toBeTruthy())
  expect(top().textContent).toContain('まだ記録がありません。')
  expect(top().querySelector('[data-testid=note-body]')).toBeNull()
})
it('distinguishes a topic titled 自己紹介 from the profile', async () => {
  const { db } = await open()
  for (const kind of ['self', 'topic'] as const)
    await writeNote(db, kind, undefined, { title: '自己紹介', body: '同文' }, active, '')
  await vi.waitFor(() => expect(top().textContent).toContain('話題：自己紹介'))
})
it('matches a Greek capital sigma even at a query boundary', async () => {
  const { db } = await open()
  await writeNote(db, 'topic', undefined, { ...fields, body: 'ΟΣΑ' }, active, '')
  await vi.waitFor(() => expect(el('note-row')).toBeTruthy())
  await input(el('notes-query'), 'ΟΣ')
  expect(top().textContent).toContain('ΟΣΑ')
})
it('rejects an unsaved pre-erase draft and accepts fresh writes after each wipe', async () => {
  const { db } = await harness()
  for (let i = 0; i < 2; i++) {
    const before = await noteSnapshot(db)
    await deleteAllData(db)
    const after = await noteSnapshot(db)
    expect(after.generation).not.toBe(before.generation)
    expect(await writeNote(db, 'topic', undefined, fields, active, before.generation)).toBe('changed')
    expect(await writeNote(db, 'topic', undefined, fields, active, after.generation)).toBe('saved')
  }
})
