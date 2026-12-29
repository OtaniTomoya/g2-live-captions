import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createSnapshot, readSnapshot } from '../src/backup-snapshot'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { AppDB } from '../src/db'
import { session } from './helpers/lifecycle'

let db: AppDB
const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const id = crypto.randomUUID()
const run = () => createSnapshot(db, settings, () => true, new AbortController().signal)
beforeEach(async () => {
  db = new AppDB(crypto.randomUUID())
  await db.open()
  await db.sessions.add({ ...session(id), endedAt: 50 })
})
afterEach(async () => {
  await db.delete()
})

import { prepareHistory } from '../src/backup-restore'

it('preserves edits and titles without restarting an unfinished request', async () => {
  const jobId = crypto.randomUUID()
  await db.sessions.update(id, {
    transcriptRevision: 3,
    post: {
      phase: 'sending',
      id: jobId,
      destination: 'https://example.org',
      revision: 3,
      spent: 1,
      attempts: 1,
      title: '候補',
    },
    title: '手動',
    referencesAllowed: true,
    inboxConsent: crypto.randomUUID(),
  })
  await db.segments.add({ sessionId: id, id: 12, at: 4, text: '元の文', editedText: '訂正版', speaker: 'other' })
  const { bytes } = await run()
  const rows = prepareHistory(bytes, settings)
  const saved = rows.sessions[0]!
  expect(saved).toMatchObject({
    id,
    title: '手動',
    transcriptRevision: 3,
    state: { recordingDesired: false, cueState: 'off', prepNote: '' },
    post: { phase: 'stopped', title: '候補', spent: 1 },
  })
  expect(saved.post?.id).not.toBe(jobId)
  expect(saved.post?.destination).toBeUndefined()
  expect(saved.referencesAllowed).toBeFalsy()
  expect(saved.inboxConsent).toBeUndefined()
  expect(rows.segments).toMatchObject([{ sessionId: id, id: 12, editedText: '訂正版' }])
})
it('regenerates link identities together across conversations', async () => {
  const group = crypto.randomUUID(),
    a = crypto.randomUUID(),
    b = crypto.randomUUID(),
    other = crypto.randomUUID()
  await db.sessions.update(id, { participants: [{ id: a, name: '甲' }], peopleLinks: { [a]: group } })
  await db.sessions.add({
    ...session(other),
    endedAt: 70,
    participants: [{ id: b, name: '乙' }],
    peopleLinks: { [b]: group },
  })
  const { bytes } = await run()
  const rows = prepareHistory(bytes, settings)
  const link = rows.sessions.find((s) => s.id === id)?.peopleLinks?.[a]
  expect(link).toBeTruthy()
  expect(link).not.toBe(group)
  expect(rows.sessions.find((s) => s.id === other)?.peopleLinks?.[b]).toBe(link)
})
it('keeps citation offsets, card contents and task ownership on re-export', async () => {
  const sources = [{ id: 10, start: 2, quote: '提出する' }]
  const token = crypto.randomUUID()
  await db.sessions.update(id, { transcriptRevision: 2, marks: { ブックマーク: [10] } })
  await db.segments.add({ id: 10, sessionId: id, at: 10, text: '旧', editedText: '🌸提出する', speaker: 'self' })
  await db.minutes.add({
    id: 3,
    sessionId: id,
    at: 20,
    kind: 'todo',
    text: '提出',
    answer: '',
    accepted: { revision: 2, sources },
  })
  await db.tasks.add({
    id: crypto.randomUUID(),
    title: '提出',
    createdAt: 25,
    status: 'open',
    urgent: false,
    due: null,
    category: '仕事',
    sessionId: id,
    minuteId: 3,
    revision: 7,
  })
  await db.recaps.add({
    sessionId: id,
    generation: token,
    revision: 2,
    at: 30,
    style: '標準',
    count: 1,
    template: { id: 'general', version: 1, name: '概要' },
    points: [{ kind: 'action', text: '提出', sources }],
  })
  await db.cards.add({ id: crypto.randomUUID(), kind: '場所', title: '公園', body: '', version: token, updatedAt: 42 })
  const { bytes } = await run()
  const wire = JSON.parse(new TextDecoder().decode(bytes))
  for (const range of [
    { from: -1e20, to: 10 },
    { from: 10, to: 1e20 },
  ]) {
    wire.conversations[0].history.recap.uncited = [range]
    expect(() => readSnapshot(new TextEncoder().encode(JSON.stringify(wire)), settings)).toThrow()
  }
  const rows = prepareHistory(bytes, settings)
  expect(rows.cards[0]?.version).not.toBe(token)
  expect(rows.recaps[0]?.generation).not.toBe(token)
  expect(rows.tasks[0]?.revision).toBe(1)
  const target = new AppDB(crypto.randomUUID())
  try {
    await target.open()
    await target.sessions.bulkAdd(rows.sessions)
    await target.segments.bulkAdd(rows.segments)
    await target.minutes.bulkAdd(rows.minutes)
    await target.recaps.bulkAdd(rows.recaps)
    await target.tasks.bulkAdd(rows.tasks)
    await target.cards.bulkAdd(rows.cards)
    const copy = await createSnapshot(target, settings, () => true, new AbortController().signal)
    expect(readSnapshot(copy.bytes, settings)).toEqual({
      ...readSnapshot(bytes, settings),
      createdAt: expect.any(Number),
    })
  } finally {
    await target.delete()
  }
})
