// standalone recovery
import 'fake-indexeddb/auto'
import { beforeEach, expect, it, vi } from 'vitest'
import { hourSamples, removeAudio } from '../src/audio/archive'
import { intervalCipher, newRecoverySecret } from '../src/audio/archive-cipher'
import { readPage } from '../src/audio/archive-pages'
import { restoreInterval } from '../src/audio/archive-restore'
import { AppDB, deleteAllData } from '../src/db'
import { ARCHIVE_WORKERS } from '../src/providers'

const origin = 'https://audio.invalid'
const service = { origin, apiKey: newRecoverySecret().replace('g2ar_', 'g2ac_') }
const secret = newRecoverySecret()
const group = crypto.randomUUID()
const row = {
  group,
  interval: crypto.randomUUID(),
  samples: 2,
  blocks: 1,
  complete: 1 as const,
  created: 1,
  expires: 1000,
}
let db: AppDB
const signal = new AbortController().signal
const active = () => true
const fetcher = vi.fn<typeof fetch>()
const binary = (bytes: Uint8Array<ArrayBuffer>) =>
  new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } })
const block = { at: 900, pcm: Int16Array.of(-42, 312) }
const recover = () => restoreInterval(db, service, row, secret, signal, active)
beforeEach(async () => {
  db = new AppDB(crypto.randomUUID())
  const workers = ARCHIVE_WORKERS as Set<string>
  const saved = [...workers]
  workers.clear()
  workers.add(origin)
  vi.stubGlobal('origin', 'https://app.invalid')
  vi.stubGlobal('fetch', fetcher.mockReset())
  return async () => {
    workers.clear()
    for (const site of saved) workers.add(site)
    vi.unstubAllGlobals()
    await db.delete()
  }
})
it('restores once and deletes locally without creating a session or remote removal', async () => {
  const c = await intervalCipher(secret, group, row.interval, signal)
  fetcher.mockResolvedValueOnce(binary(await c.seal(1, 2))).mockResolvedValueOnce(binary(await c.block(0, block)))
  const id = await recover()
  const saved = await db.audioInfo.get(id)
  expect(saved?.recovery?.ready).toBe(true)
  expect(await readPage(db.audioChunks, saved!.intervals[0]!, 0)).toEqual(block.pcm)
  expect(await db.sessions.count()).toBe(0)
  await expect(recover()).rejects.toMatchObject({ reason: 'duplicate' })
  expect(fetcher).toHaveBeenCalledTimes(2)
  await removeAudio(db, id)
  expect(await db.recordingRemovals.count()).toBe(0)
  expect(await db.audioChunks.count()).toBe(0)
})
it('refuses capacity overflow before downloading', async () => {
  await db.audioInfo.add({ sessionId: 'full', samples: 2 * hourSamples - 1, intervals: [] })
  await expect(recover()).rejects.toMatchObject({ reason: 'capacity' })
  expect(fetcher).not.toHaveBeenCalled()
})
it('does not resurrect data after local reset', async () => {
  const c = await intervalCipher(secret, group, row.interval, signal)
  fetcher.mockResolvedValueOnce(binary(await c.seal(1, 2))).mockImplementationOnce(async () => {
    await deleteAllData(db)
    return binary(await c.block(0, block))
  })
  await expect(recover()).rejects.toMatchObject({ reason: 'cancelled' })
  expect(await db.audioInfo.count()).toBe(0)
  expect(await db.audioChunks.count()).toBe(0)
})
it('removes verified staging blocks on a corrupt tail', async () => {
  const c = await intervalCipher(secret, group, row.interval, signal)
  fetcher
    .mockResolvedValueOnce(binary(await c.seal(2, 32002)))
    .mockResolvedValueOnce(binary(await c.block(0, { at: 3, pcm: new Int16Array(32000) })))
    .mockImplementationOnce(async () => {
      expect((await db.audioInfo.toArray())[0]?.intervals).toEqual([])
      expect(await db.audioChunks.count()).toBe(1)
      return binary(new Uint8Array(40))
    })
  await expect(
    restoreInterval(db, service, { ...row, samples: 32002, blocks: 2 }, secret, signal, active),
  ).rejects.toMatchObject({ reason: 'decrypt' })
  expect(await db.audioInfo.count()).toBe(0)
  expect(await db.audioChunks.count()).toBe(0)
})
it('reserves a single copy across simultaneous requests and labels an unsealed snapshot', async () => {
  const c = await intervalCipher(secret, group, row.interval, signal)
  fetcher.mockResolvedValueOnce(binary(await c.block(0, block)))
  const start = () => restoreInterval(db, service, { ...row, complete: 0 }, secret, signal, active)
  const results = await Promise.allSettled([start(), start()])
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
  expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { reason: 'duplicate' } })
  expect(fetcher).toHaveBeenCalledOnce()
  expect(await db.audioInfo.toArray()).toMatchObject([
    { recovery: { ready: true, created: 1 }, intervals: [{ consentAt: null, complete: false }] },
  ])
})
it('removes the local reservation when the foreground grant expires during read', async () => {
  const abort = new AbortController()
  const c = await intervalCipher(secret, group, row.interval, signal)
  const bytes = await c.block(0, block)
  fetcher.mockResolvedValueOnce(binary(await c.seal(1, 2))).mockImplementationOnce(async () => {
    abort.abort()
    return binary(bytes)
  })
  await expect(restoreInterval(db, service, row, secret, abort.signal, active)).rejects.toMatchObject({
    reason: 'cancelled',
  })
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(await db.audioInfo.count()).toBe(0)
  expect(await db.audioChunks.count()).toBe(0)
})
it('does not fetch audio after the user discards the reservation during seal verification', async () => {
  const c = await intervalCipher(secret, group, row.interval, signal)
  const seal = await c.seal(1, 2)
  fetcher
    .mockImplementationOnce(async () => {
      const [info] = await db.audioInfo.toArray()
      await removeAudio(db, info!.sessionId)
      return binary(seal)
    })
    .mockResolvedValueOnce(binary(await c.block(0, block)))
  await expect(recover()).rejects.toMatchObject({ reason: 'cancelled' })
  expect(fetcher).toHaveBeenCalledOnce()
  expect(await db.audioChunks.count()).toBe(0)
})
it('reserves the remaining local quota before a concurrent restore can download', async () => {
  await db.audioInfo.add({ sessionId: 'almost-full', samples: 2 * hourSamples - 2, intervals: [] })
  const c = await intervalCipher(secret, group, row.interval, signal)
  const seal = await c.seal(1, 2)
  let reason: unknown
  fetcher
    .mockImplementationOnce(async () => {
      try {
        await restoreInterval(db, service, { ...row, interval: crypto.randomUUID() }, secret, signal, active)
      } catch (e) {
        reason = e
      }
      return binary(seal)
    })
    .mockResolvedValueOnce(binary(await c.block(0, block)))
  await recover()
  expect(reason).toMatchObject({ reason: 'capacity' })
  expect(fetcher).toHaveBeenCalledTimes(2)
})
it('paces a five-minute restore below the Worker limit of 120 requests per minute', async () => {
  const c = await intervalCipher(secret, group, row.interval, signal)
  const record = { ...row, blocks: 150, samples: 150 * 32000 }
  const data = { pcm: new Int16Array(32000), at: 1 }
  const times: number[] = []
  fetcher.mockImplementation(async () => {
    const seq = times.length - 1
    times.push(Date.now())
    return binary(seq < 0 ? await c.seal(record.blocks, record.samples) : await c.block(seq, data))
  })
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    const result = restoreInterval(db, service, record, secret, signal, active)
    let pending = true
    result.then(
      () => (pending = false),
      () => (pending = false),
    )
    while (pending) {
      await new Promise<void>((resolve) => setImmediate(resolve))
      if (vi.getTimerCount()) await vi.runOnlyPendingTimersAsync()
    }
    await result
    expect(times).toHaveLength(151)
    for (let i = 120; i < times.length; i++) expect(times[i]! - times[i - 120]!).toBeGreaterThan(60000)
  } finally {
    vi.useRealTimers()
  }
})
