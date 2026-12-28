import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { storeAudio } from '../src/audio/archive'
import { recordingGroup } from '../src/audio/archive-groups'
import { committedAudio } from '../src/audio/archive-source'
import { AppDB } from '../src/db'
import { session } from './helpers/lifecycle'

let db: AppDB
const signal = new AbortController().signal
const source = { sessionId: 'a', startedAt: 0, consentAt: 500, interval: crypto.randomUUID() }
const block = { at: 1000, pcm: Int16Array.of(1, -2) }
beforeEach(async () => {
  db = new AppDB(crypto.randomUUID())
  await db.sessions.add(session('a'))
  await storeAudio(db, 'a', 0, 'earlier', 10, signal, { at: 100, pcm: Int16Array.of(100) })
  await storeAudio(db, 'a', 0, 'earlier', 10, signal)
  await storeAudio(db, 'a', 0, source.interval, 500, signal, block)
})
afterEach(async () => {
  await db.delete()
})
it('reads only the new interval and requires local completion to seal', async () => {
  const read = committedAudio(db, source, signal)
  expect(await read(0)).toEqual({ block })
  await expect(read(1)).rejects.toThrow()
  await expect(read(1, true)).rejects.toThrow()
  await storeAudio(db, 'a', 0, source.interval, 500, signal)
  expect(await read(1, true)).toEqual({ total: 2 })
  await expect(read(0, true)).rejects.toThrow()
})
it.each([{ startedAt: 1 }, { interval: 'earlier' }, { consentAt: 499 }])(
  'requires exact session and consent',
  async (change) => {
    await expect(committedAudio(db, { ...source, ...change }, signal)(0)).rejects.toThrow()
  },
)
it('rejects an inconsistent chunk even if its key matches', async () => {
  await db.audioChunks.update(['a', 1], { interval: 'earlier' })
  await expect(committedAudio(db, source, signal)(0)).rejects.toThrow()
})

import { vi } from 'vitest'
import { intervalCipher, newRecoverySecret } from '../src/audio/archive-cipher'
import { uploadRecording } from '../src/audio/archive-upload'
import { ARCHIVE_WORKERS } from '../src/providers'

const origin = 'https://archive.invalid'
const apiKey = newRecoverySecret().replace('g2ar_', 'g2ac_')
const grant = {
  service: { origin, apiKey },
  secret: newRecoverySecret(),
  group: '',
  revision: crypto.randomUUID(),
  days: 2,
  active: () => true,
  signal,
}
const remote = crypto.randomUUID()
const fetcher = vi.fn<typeof fetch>()
const accepted = () => new Response(null, { status: 204 })
beforeEach(async () => {
  const workers = ARCHIVE_WORKERS as Set<string>
  const saved = [...workers]
  workers.clear()
  workers.add(origin)
  vi.stubGlobal('origin', 'https://app.invalid')
  vi.stubGlobal('fetch', fetcher.mockReset())
  grant.group = await recordingGroup(db, 'a', 0, origin, grant.active)
  return () => {
    workers.clear()
    for (const site of saved) workers.add(site)
    vi.unstubAllGlobals()
  }
})
it('transfers an acknowledged interval with a single identical retry', async () => {
  fetcher
    .mockResolvedValueOnce(Response.json({ interval: remote }, { status: 201 }))
    .mockRejectedValueOnce(Error())
    .mockResolvedValueOnce(accepted())
    .mockResolvedValueOnce(accepted())
  const upload = uploadRecording(db, source, grant)
  await storeAudio(db, 'a', 0, upload.localInterval, 500, signal, block)
  upload.committed()
  await storeAudio(db, 'a', 0, upload.localInterval, 500, signal)
  expect(await upload.finish()).toBe('complete')
  expect(fetcher).toHaveBeenCalledTimes(4)
  const body = (n: number) => (fetcher.mock.calls[n]![1]!.body as Uint8Array<ArrayBuffer>).buffer
  expect(body(1)).toEqual(body(2))
  const cipher = await intervalCipher(grant.secret, grant.group, remote, signal)
  expect(await cipher.read(0, 2, body(1))).toEqual(block)
  await cipher.verify(1, 2, body(3))
})
it('does not open an empty or revoked recording', async () => {
  const upload = uploadRecording(db, source, grant)
  expect(await upload.finish()).toBe('empty')
  const revoked = uploadRecording(db, source, grant)
  revoked.committed()
  revoked.cancel()
  expect(await revoked.done).toBe('interrupted')
  expect(fetcher).not.toHaveBeenCalled()
})
it('never retries an ambiguous open', async () => {
  fetcher.mockRejectedValue(Error())
  const upload = uploadRecording(db, source, grant)
  await storeAudio(db, 'a', 0, upload.localInterval, 500, signal, block)
  upload.committed()
  expect(await upload.done).toBe('failed')
  expect(fetcher).toHaveBeenCalledTimes(1)
})
it('refuses to seal a locally incomplete recording', async () => {
  fetcher.mockResolvedValueOnce(Response.json({ interval: remote }, { status: 201 })).mockResolvedValueOnce(accepted())
  const upload = uploadRecording(db, source, grant)
  await storeAudio(db, 'a', 0, upload.localInterval, 500, signal, block)
  upload.committed()
  expect(await upload.finish()).toBe('failed')
  expect(fetcher).toHaveBeenCalledTimes(2)
})

import { recordAudio } from '../src/audio/archive'

it('keeps local completion independent of a hung request and cancels it on exit', async () => {
  const entered = vi.fn()
  fetcher.mockImplementation(() => {
    entered()
    return new Promise(() => {})
  })
  await db.sessions.add(session('b'))
  const capture = recordAudio(db, 'b', 0, 500, () => expect.fail(), {
    ...grant,
    group: await recordingGroup(db, 'b', 0, origin, grant.active),
  })
  capture.push({ at: 2060, samples: new Int16Array(32000) })
  await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce())
  expect(await capture.stop()).toBe(true)
  expect((await db.audioInfo.get('b'))?.intervals[0]?.complete).toBe(true)
  capture.cancelUpload?.()
  expect(await capture.uploaded).toBe('interrupted')
  expect(fetcher).toHaveBeenCalledTimes(1)
})
it('only transfers the newly consented interval, in order, including the short tail', async () => {
  fetcher
    .mockResolvedValueOnce(Response.json({ interval: remote }, { status: 201 }))
    .mockImplementation(async () => accepted())
  const capture = recordAudio(db, 'a', 0, 900, () => expect.fail(), grant)
  capture.push({ at: 3000, samples: new Int16Array(32001).fill(42) })
  expect(await capture.stop()).toBe(true)
  expect(await capture.uploaded).toBe('complete')
  const commands = fetcher.mock.calls.map(([, init]) =>
    JSON.parse(new Headers(init?.headers).get('x-archive-command')!),
  )
  expect(commands).toEqual([
    { op: 'open', group: grant.group, revision: grant.revision, days: 2 },
    { op: 'append', seq: 0, interval: remote, samples: 32000 },
    { op: 'append', seq: 1, interval: remote, samples: 1 },
    { op: 'seal', seq: 2, interval: remote },
  ])
  const cipher = await intervalCipher(grant.secret, grant.group, remote, signal)
  const body = (n: number) => (fetcher.mock.calls[n]![1]!.body as Uint8Array<ArrayBuffer>).buffer
  expect((await cipher.read(1, 1, body(2))).pcm).toEqual(Int16Array.of(42))
  await cipher.verify(2, 32001, body(3))
})
it('never uploads an uncommitted block', async () => {
  const failed = vi.fn()
  const capture = recordAudio(db, 'a', 0, 900, failed, grant)
  vi.spyOn(db.audioChunks, 'add').mockRejectedValueOnce(Error())
  capture.push({ at: 3000, samples: Int16Array.of(3) })
  expect(await capture.stop()).toBe(false)
  expect(failed).toHaveBeenCalledOnce()
  expect(await capture.uploaded).toBe('interrupted')
  expect(fetcher).not.toHaveBeenCalled()
})
it('expires the final drain and aborts the in-flight request', async () => {
  fetcher.mockImplementation(() => new Promise(() => {}))
  const upload = uploadRecording(db, source, grant)
  await storeAudio(db, 'a', 0, upload.localInterval, 500, signal, block)
  upload.committed()
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const done = upload.finish()
    await vi.advanceTimersByTimeAsync(20000)
    expect(await done).toBe('interrupted')
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})
it.each([400, 401, 403, 409, 412, 413, 415, 429])('stops on refusal %i without retry', async (status) => {
  fetcher
    .mockResolvedValueOnce(Response.json({ interval: remote }, { status: 201 }))
    .mockResolvedValueOnce(new Response(null, { status }))
  const upload = uploadRecording(db, source, grant)
  await storeAudio(db, 'a', 0, upload.localInterval, 500, signal, block)
  upload.committed()
  expect(await upload.done).toBe('failed')
  expect(fetcher).toHaveBeenCalledTimes(2)
})
it('caps retries across the entire interval', async () => {
  fetcher
    .mockResolvedValueOnce(Response.json({ interval: remote }, { status: 201 }))
    .mockRejectedValueOnce(Error())
    .mockResolvedValueOnce(accepted())
    .mockRejectedValueOnce(Error())
  const upload = uploadRecording(db, source, grant)
  await storeAudio(db, 'a', 0, upload.localInterval, 500, signal, block)
  upload.committed()
  await storeAudio(db, 'a', 0, upload.localInterval, 500, signal)
  expect(await upload.finish()).toBe('failed')
  expect(fetcher).toHaveBeenCalledTimes(4)
})
it.each(['all', 'privacy'] as const)('checks a pending %s deletion again after a delayed open', async (scope) => {
  fetcher
    .mockImplementationOnce(async () => {
      await db.deletion.put({ scope, id: crypto.randomUUID() })
      return Response.json({ interval: remote }, { status: 201 })
    })
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
  const upload = uploadRecording(db, source, grant)
  await storeAudio(db, 'a', 0, upload.localInterval, 500, signal, block)
  upload.committed()
  expect(await upload.done).toBe('failed')
  expect(fetcher).toHaveBeenCalledTimes(1)
})
it('does not retry when deletion starts during the first attempt', async () => {
  fetcher
    .mockResolvedValueOnce(Response.json({ interval: remote }, { status: 201 }))
    .mockImplementationOnce(async () => {
      await db.deletion.put({ scope: 'all', id: crypto.randomUUID() })
      throw Error()
    })
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
  const upload = uploadRecording(db, source, grant)
  await storeAudio(db, 'a', 0, upload.localInterval, 500, signal, block)
  upload.committed()
  expect(await upload.done).toBe('failed')
  expect(fetcher).toHaveBeenCalledTimes(2)
})
it('drops a late open response on consent withdrawal', async () => {
  const consent = new AbortController()
  fetcher.mockImplementationOnce(async () => {
    consent.abort()
    return Response.json({ interval: remote }, { status: 201 })
  })
  const upload = uploadRecording(db, source, { ...grant, signal: consent.signal })
  await storeAudio(db, 'a', 0, upload.localInterval, 500, signal, block)
  upload.committed()
  expect(await upload.done).toBe('interrupted')
  expect(fetcher).toHaveBeenCalledTimes(1)
})
it('never accepts a caller-selected old interval', async () => {
  fetcher.mockResolvedValueOnce(new Response(null, { status: 403 }))
  const upload = uploadRecording(db, source, grant)
  upload.committed()
  expect(await upload.finish()).toBe('failed')
  expect(fetcher).not.toHaveBeenCalled()
})
it('rejects the local session UUID as the cloud group even in uppercase', async () => {
  const id = crypto.randomUUID()
  await db.sessions.add(session(id))
  fetcher.mockResolvedValueOnce(new Response(null, { status: 403 }))
  const capture = recordAudio(db, id, 0, 500, () => expect.fail(), { ...grant, group: id.toUpperCase() })
  capture.push({ at: 3000, samples: Int16Array.of(3) })
  expect(await capture.stop()).toBe(true)
  expect(await capture.uploaded).toBe('failed')
  expect(fetcher).not.toHaveBeenCalled()
})
it('starts the final transfer deadline synchronously before local writes finish', async () => {
  const capture = recordAudio(db, 'a', 0, 500, () => expect.fail(), grant)
  const timer = vi.spyOn(globalThis, 'setTimeout')
  const stopped = capture.stop()
  const armed = timer.mock.calls.some(([, ms]) => ms === 20000)
  timer.mockRestore()
  await stopped
  expect(armed).toBe(true)
})

it('refuses a cloud group linked to a different conversation before opening', async () => {
  await db.sessions.add(session('b'))
  const capture = recordAudio(db, 'b', 0, 500, () => expect.fail(), grant)
  capture.push({ at: 3000, samples: Int16Array.of(3) })
  expect(await capture.stop()).toBe(true)
  expect(await capture.uploaded).toBe('failed')
  expect(fetcher).not.toHaveBeenCalled()
})
