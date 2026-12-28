import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createSnapshot, readSnapshot } from '../src/backup-snapshot'
import { DEFAULT_SETTINGS, newResetId, SettingsSchema } from '../src/config'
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
it('round trips the manifest and restores speech order without network or unrelated data', async () => {
  const send = vi.spyOn(globalThis, 'fetch')
  try {
    await db.segments.bulkAdd(
      [30, 20, 20].map((at, i) => ({ sessionId: id, at, text: '例' + i, speaker: 'self' as const })),
    )
    await db.meetings.put({
      sessionId: id,
      text: '除外する予定',
      day: 'today',
      generation: 'secret',
      zone: 'UTC',
      startedAt: 0,
    })
    const { bytes, counts } = await run()
    expect(counts.segments).toBe(3)
    expect(new TextDecoder().decode(bytes)).not.toContain('除外する予定')
    const result = readSnapshot(bytes, settings)
    expect(result.conversations[0]?.speech.segments.map((r) => r.text)).toEqual(['例1', '例2', '例0'])
    const data = JSON.parse(new TextDecoder().decode(bytes))
    data.counts.segments++
    expect(() => readSnapshot(new TextEncoder().encode(JSON.stringify(data)), settings)).toThrow()
    expect(send).not.toHaveBeenCalled()
  } finally {
    send.mockRestore()
  }
})
it('refuses uncommitted or deleted content, missing rows and cancellation', async () => {
  await db.sessions.update(id, { endedAt: null })
  await expect(run()).rejects.toMatchObject({ reason: 'unavailable' })
  await db.sessions.update(id, { endedAt: 80 })
  await db.deletion.add({ scope: 'privacy', id: 'pending' })
  await expect(run()).rejects.toMatchObject({ reason: 'unavailable' })
  await db.deletion.clear()
  await db.segments.add({ sessionId: 'other', at: 1, text: '一件', speaker: 'self' })
  await expect(run()).rejects.toMatchObject({ reason: 'invalid' })
  await expect(createSnapshot(db, settings, () => false, new AbortController().signal)).rejects.toMatchObject({
    reason: 'cancelled',
  })
})
it('blocks retention grace data and private mode at both boundaries', async () => {
  const { bytes } = await run()
  const locked = { ...settings, privateMode: true }
  expect(() => readSnapshot(bytes, locked)).toThrow()
  await expect(createSnapshot(db, locked, () => true, new AbortController().signal)).rejects.toMatchObject({
    reason: 'unavailable',
  })
  await db.retention.put({
    id: 'local',
    days: 30,
    revision: crypto.randomUUID(),
    checked: 100,
    pending: [{ id, end: 50, since: 90 }],
  })
  await expect(run()).rejects.toMatchObject({ reason: 'unavailable' })
})
it('checks encoded input size and rejects malformed UTF-8', async () => {
  expect(() => readSnapshot(new Uint8Array(8 * 1024 * 1024 + 1), settings)).toThrow(
    expect.objectContaining({ reason: 'capacity' }),
  )
  expect(() => readSnapshot(Uint8Array.of(255), settings)).toThrow()
  await db.segments.add({ sessionId: id, at: 1, text: '長'.repeat(2800000), speaker: 'self' })
  await expect(run()).rejects.toMatchObject({ reason: 'capacity' })
})
it('discards a scan cancelled while reading and leaves storage untouched', async () => {
  const controller = new AbortController()
  const cancel = () => {
    controller.abort()
    return undefined
  }
  db.sessions.hook('reading', (row) => {
    cancel()
    return row
  })
  await expect(createSnapshot(db, settings, () => true, controller.signal)).rejects.toMatchObject({
    reason: 'cancelled',
  })
  expect(await db.sessions.count()).toBe(1)
})
it('rejects reordered turns that would change meaning on restore, including timestamp ties', async () => {
  await db.segments.bulkAdd(
    [10, 10, 20].map((at, i) => ({ sessionId: id, at, text: '例' + i, speaker: 'self' as const })),
  )
  const { bytes } = await run()
  for (const order of [
    [1, 0, 2],
    [0, 2, 1],
  ]) {
    const data = JSON.parse(new TextDecoder().decode(bytes))
    const speech = data.conversations[0].speech
    speech.segments = order.map((i) => speech.segments[i])
    expect(() => readSnapshot(new TextEncoder().encode(JSON.stringify(data)), settings)).toThrow()
  }
})
it('rejects global key collisions even when counts and local references match', async () => {
  const other = crypto.randomUUID()
  await db.sessions.add({ ...session(other), endedAt: 100 })
  await db.segments.bulkAdd(
    [id, other].map((sessionId) => ({ sessionId, at: 30, text: '例', speaker: 'self' as const })),
  )
  const { bytes } = await run()
  const data = JSON.parse(new TextDecoder().decode(bytes))
  data.conversations[1].speech.segments[0].id = data.conversations[0].speech.segments[0].id
  expect(() => readSnapshot(new TextEncoder().encode(JSON.stringify(data)), settings)).toThrow()
})
it('rejects raw overflow even when the oversized field is not portable', async () => {
  const row = await db.sessions.get(id)
  await db.sessions.update(id, { state: { ...row!.state, summary: '長'.repeat(11200000) } })
  await expect(run()).rejects.toMatchObject({ reason: 'capacity' })
})

it('excludes Drive authorization, reservations and receipts on export and rejects injected links on restore', async () => {
  const drive = {
    origin: 'https://drive.invalid',
    generation: newResetId(),
    envelope: 'A'.repeat(16) + '.' + 'b'.repeat(32),
  }
  const local = { ...settings, drive }
  const receipt = {
    id: 'synthetic_document_id',
    revision: 'private-revision',
    fingerprint: 'x'.repeat(44),
    version: '4321',
  }
  const driveDocument = {
    id: crypto.randomUUID(),
    marker: crypto.randomUUID(),
    started: 10,
    generation: drive.generation,
    state: 'accepted' as const,
    receipt,
  }
  await db.sessions.update(id, { driveDocument })
  const { bytes } = await createSnapshot(db, local, () => true, new AbortController().signal)
  const raw = new TextDecoder().decode(bytes)
  for (const value of [
    'driveDocument',
    drive.origin,
    drive.generation,
    drive.envelope,
    driveDocument.id,
    driveDocument.marker,
    receipt.id,
    receipt.revision,
    receipt.fingerprint,
  ])
    expect(raw).not.toContain(value)
  expect(readSnapshot(bytes, settings).conversations[0]?.info).not.toHaveProperty('driveDocument')
  const parsed = JSON.parse(raw)
  parsed.conversations[0].info.driveDocument = driveDocument
  expect(() => readSnapshot(new TextEncoder().encode(JSON.stringify(parsed)), settings)).toThrow()
})

it('excludes OneDrive grants and filenames and rejects restored upload attempts', async () => {
  const onedrive = {
    origin: 'https://onedrive.invalid',
    generation: newResetId(),
    envelope: 'A'.repeat(16) + '.' + 'c'.repeat(32),
  }
  const oneDriveDocument = {
    id: crypto.randomUUID(),
    marker: crypto.randomUUID(),
    generation: onedrive.generation,
    state: 'unknown' as const,
  }
  await db.sessions.update(id, { oneDriveDocument })
  const { bytes } = await createSnapshot(db, { ...settings, onedrive }, () => true, new AbortController().signal)
  const raw = new TextDecoder().decode(bytes)
  for (const value of ['oneDriveDocument', ...Object.values(onedrive), oneDriveDocument.id, oneDriveDocument.marker])
    expect(raw).not.toContain(value)
  expect(readSnapshot(bytes, settings).conversations[0]?.info).not.toHaveProperty('oneDriveDocument')
  const parsed = JSON.parse(raw)
  parsed.conversations[0].info.oneDriveDocument = oneDriveDocument
  expect(() => readSnapshot(new TextEncoder().encode(JSON.stringify(parsed)), settings)).toThrow()
})
