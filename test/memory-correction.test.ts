import 'fake-indexeddb/auto'
import { afterEach, expect, it } from 'vitest'
import { AppDB } from '../src/db'
import { liveMemory } from '../src/live-memory'
import { previewCorrection, saveCorrection } from '../src/memory-correction'
import { writeNote } from '../src/notes'
import { configured } from './helpers/ui'

const db = new AppDB('correction-' + crypto.randomUUID())
const settings = configured()
const preview = (body: string) => previewCorrection(db, settings, body)
const save = (plan: Awaited<ReturnType<typeof preview>>) => saveCorrection(db, settings, plan, () => true)
const read = async (question: string) =>
  (await liveMemory(db, '', question, settings, new AbortController().signal)).memory
afterEach(async () => {
  await db.notes.clear()
  await db.noteEpoch.clear()
})

it.each([
  ['サラの妹はエイミーです。', 'サラの妹はメアリーです。', 'サラの妹は誰？', 'キサラの妹は誰？'],
  ["Sarah's sister is Amy", 'Sarah’s sister is Mary', "Who is Sarah's sister?", "Who is Masarah's sister?"],
])('replaces only the confirmed fact and invalidates stale evidence for %s', async (body, next, question, other) => {
  const initial = await preview(body)
  expect(await db.notes.count()).toBe(0)
  expect(await save(initial)).toBe('saved')
  const first = await read(question)
  expect(first?.hits.map((h) => h.text)).toEqual([body])
  expect(await first?.valid()).toBe(true)
  const changed = await preview(next)
  expect(changed.before?.body).toBe(body)
  expect(await save(changed)).toBe('saved')
  expect(await first?.valid()).toBe(false)
  expect((await read(question))?.hits.map((h) => h.text)).toEqual([next])
  expect(await read(other)).toBeUndefined()
  expect(await db.notes.count()).toBe(1)
})

it('refuses concurrent creation, manual edits and erase', async () => {
  const initial = await preview('サラの妹はエイミー')
  const stale = await preview('サラの妹はメアリー')
  expect(await save(initial)).toBe('saved')
  expect(await save(stale)).toBe('changed')
  const edited = await preview('サラの妹はメアリー')
  expect(await writeNote(db, 'note', edited.before, { title: 'サラの妹', body: '手入力' }, () => true, '')).toBe(
    'saved',
  )
  expect(await save(edited)).toBe('changed')
  await expect(preview('サラの妹はメアリー')).rejects.toThrow()
  const fresh = await preview('サラの兄は太郎')
  await db.noteEpoch.put({ id: 'current', token: crypto.randomUUID() })
  expect(await save(fresh)).toBe('changed')
  expect((await db.notes.toArray()).map((n) => n.body)).toEqual(['手入力'])
})

it('blocks private, hidden, ambiguous and cancelled inputs', async () => {
  await expect(previewCorrection(db, { ...settings, privateMode: true }, '妹はサラ')).rejects.toThrow()
  for (const text of ['妹は誰？', '妹はサ\u200bラ', '妹はサラは次女', '妹は', '妹：\nサラ'])
    await expect(preview(text)).rejects.toThrow()
  const plan = await preview('はるかの妹：サラ')
  expect(plan.title).toBe('はるかの妹')
  expect(await saveCorrection(db, settings, plan, () => false)).toBe('expired')
  expect(await db.notes.count()).toBe(0)
})

it('matches only the requested relationship, including kana boundaries', async () => {
  for (const body of [
    'サラの兄は太郎',
    'サラの妹の住所は東京',
    'みさきの妹は別人',
    'さやあやの妹は別人',
    'サラの妹はエイミー',
  ])
    await save(await preview(body))
  expect((await read('サラの妹は誰？'))?.hits.map((h) => h.text)).toEqual(['サラの妹はエイミー'])
  expect(await read('さきの妹は？')).toBeUndefined()
  expect(await read('あやの妹は誰？')).toBeUndefined()
})
it('keeps time values intact when updating with an explicit separator', async () => {
  const first = await preview('開始時刻は10:30')
  expect(first.title).toBe('開始時刻')
  await save(first)
  const changed = await preview('開始時刻：11:00')
  expect(changed.before?.body).toBe('開始時刻は10:30')
  await save(changed)
  expect(await db.notes.count()).toBe(1)
})

it('prefers the whole subject even if it ends in a particle', async () => {
  for (const body of ['いろは：花子', 'いろ：太郎']) await save(await preview(body))
  expect((await read('いろは'))?.hits.map((h) => h.text)).toEqual(['いろは：花子'])
  expect((await read('いろは誰？'))?.hits.map((h) => h.text)).toEqual(['いろ：太郎'])
})
