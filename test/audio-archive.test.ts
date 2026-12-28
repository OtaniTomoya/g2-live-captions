import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { hourSamples, recordAudio, removeAudio, storeAudio } from '../src/audio/archive'
import { ArchiveBuffer } from '../src/audio/archive-buffer'
import { readPage } from '../src/audio/archive-pages'
import { AppDB, deleteAllData, deleteSession, finalizeSession } from '../src/db'
import { reconcile } from '../src/retention'
import { archiveWav, speechWav } from '../src/stt/gemini-wav'
import { session } from './helpers/lifecycle'

let db: AppDB
beforeEach(async () => {
  db = new AppDB(crypto.randomUUID())
  await db.sessions.bulkAdd([session('a'), session('b')])
})
afterEach(async () => {
  await db.delete()
})
const frame = (n = 160) => ({ at: 2000, pcm: new Int16Array(n).fill(-8192) })
const append = (id = 'a', n = 160) => storeAudio(db, id, 0, 'interval', 500, new AbortController().signal, frame(n))

it.each(['remove', 'retention', 'session', 'all'])('deletes audio on %s and refuses late appends', async (kind) => {
  await append()
  await expect(removeAudio(db, 'a')).rejects.toThrow()
  await finalizeSession(db, 'a', 5000)
  expect((await db.sessions.get('a'))?.endedAt).toBe(5000)
  if (kind === 'session') await deleteSession(db, 'a')
  if (kind === 'all') await deleteAllData(db)
  if (kind === 'remove') await removeAudio(db, 'a')
  if (kind === 'retention') {
    await reconcile(db, { days: 30, active: () => true, revision: undefined }, () => 31 * 86400000)
    for (let i = 32; i <= 38; i++) await reconcile(db, undefined, () => i * 86400000)
  }
  await expect(append()).rejects.toThrow()
  expect(await db.audioChunks.count()).toBe(0)
  expect(await db.audioInfo.count()).toBe(0)
  expect(!!(await db.sessions.get('a'))).toBe(kind === 'remove')
})
it('serializes quota checks for simultaneous sessions', async () => {
  await db.audioInfo.bulkAdd([
    { sessionId: 'older', samples: hourSamples, intervals: [] },
    { sessionId: 'other', samples: hourSamples - 160, intervals: [] },
  ])
  const results = await Promise.allSettled([append('a'), append('b')])
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
  expect(await db.audioChunks.count()).toBe(1)
})
it('caps each session independently', async () => {
  await db.audioInfo.add({ sessionId: 'a', samples: hourSamples - 160, intervals: [] })
  await append()
  await expect(append()).rejects.toThrow()
  expect(await db.audioChunks.count()).toBe(1)
})
it.each(['abort', 'stale', 'erase', 'quota'])('does not commit partial blocks on %s', async (kind) => {
  const ac = new AbortController()
  if (kind === 'abort')
    db.audioChunks.hook('creating', () => {
      ac.abort()
    })
  if (kind === 'erase') await db.deletion.put({ scope: 'all', id: 'x' })
  if (kind === 'quota') vi.spyOn(db.audioInfo, 'put').mockRejectedValueOnce(Error())
  await expect(storeAudio(db, 'a', kind === 'stale' ? 1 : 0, 'id', 123, ac.signal, frame())).rejects.toThrow()
  expect(await db.audioInfo.count()).toBe(0)
  expect(await db.audioChunks.count()).toBe(0)
})
it('reads only one minute, keeps the final short block and rejects missing chunks and foreign intervals', async () => {
  for (let i = 0; i < 30; i++) await append('a', 32000)
  await append()
  const row = (await db.audioInfo.get('a'))!.intervals[0]!
  expect(row.complete).toBe(false)
  const reads = vi.fn((x) => x)
  db.audioChunks.hook('reading', reads)
  const pcm = await readPage(db.audioChunks, row, 0)
  expect(reads).toHaveBeenCalledTimes(30)
  expect(new Int16Array(await archiveWav(pcm), 44).every((x) => x === -8192)).toBe(true)
  expect(await readPage(db.audioChunks, row, 30)).toHaveLength(160)
  await expect(readPage(db.audioChunks, { ...row, interval: 'other' }, 30)).rejects.toThrow()
  await db.audioChunks.delete(['a', 0])
  await expect(readPage(db.audioChunks, row, 0)).rejects.toThrow()
  await expect(archiveWav(new Int16Array(960001))).rejects.toThrow()
  await expect(speechWav(new Float32Array(176001))).rejects.toThrow()
})
it.each([0, 1, 160, 31999, 32000, 32001, 64000])('copies and flushes %i samples once', async (n) => {
  const data = frame(n).pcm
  const b = recordAudio(db, 'a', 0, 500, () => expect.fail())
  b.push({ samples: data, at: 5000 })
  data.fill(0)
  expect(await b.stop()).toBe(true)
  await b.stop()
  const info = await db.audioInfo.get('a')
  if (!n) return expect(info).toBeUndefined()
  expect(info?.intervals[0]).toMatchObject({ complete: true, samples: n, count: Math.ceil(n / 32000) })
  const pcm = await readPage(db.audioChunks, info!.intervals[0]!, 0)
  expect(pcm).toHaveLength(n)
  expect(pcm.every((x) => x === -8192)).toBe(true)
})
it.each(['timeout', 'reject', 'backlog'])('bounds writes on %s', async (kind) => {
  const fault = vi.fn()
  const append = vi.fn(async () => {
    if (kind === 'reject') throw Error()
    await new Promise<void>(() => {})
  })
  const b = new ArchiveBuffer(append, fault, 20)
  b.push({ samples: frame(kind === 'backlog' ? 96000 : 32000).pcm, at: 8000 })
  expect(await b.stop()).toBe(false)
  expect(fault).toHaveBeenCalledTimes(1)
  expect(append.mock.calls.length).toBeLessThanOrEqual(1)
})
