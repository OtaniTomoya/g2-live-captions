import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AppDB, deleteAllData } from '../src/db'
import { checkLocal, LocalStt } from '../src/stt/local'
import { modelFiles, removeModel, revision } from '../src/stt/model'
import type { SttEvent } from '../src/stt/types'

const workers: Worker[] = []
const original = modelFiles.map((f) => ({ ...f }))
let db: AppDB
let events: SttEvent[]
let stt: LocalStt
beforeEach(async () => {
  db = new AppDB(crypto.randomUUID())
  await db.open()
  for (const file of modelFiles)
    Object.assign(file, { size: 3, digest: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' })
  await db.speechModel.put({ id: 'state', revision })
  await db.speechFiles.bulkPut(modelFiles.map((f) => ({ path: f.path, bytes: new Uint8Array([97, 98, 99]).buffer })))
  workers.length = 0
  vi.stubGlobal(
    'Worker',
    vi.fn(function (this: Worker) {
      workers.push(this)
      this.postMessage = vi.fn()
      this.terminate = vi.fn()
    }),
  )
  events = []
  stt = new LocalStt(db, (e) => events.push(e))
})
afterEach(async () => {
  await stt.stop()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  for (const [i, f] of modelFiles.entries()) Object.assign(f, original[i])
  await db.delete()
})
async function worker(index = 0) {
  await vi.waitFor(() => expect(workers[index]).toBeTruthy())
  const w = workers[index]
  if (!w) throw new Error()
  return w
}
function send(w: Worker, data: unknown = []) {
  return w.onmessage?.(new MessageEvent('message', { data }))
}
const frame = { at: 16, samples: new Int16Array(256).fill(123), speaker: 'other' as const }
const final = { text: 'こんにちは', speaker: 'other', startMs: 1, endMs: 1000 }
it('copies input, bounds dispatch, emits finals and stops late results across restart', async () => {
  await stt.start()
  const old = await worker()
  const input = { ...frame, samples: frame.samples.slice(), unrelated: 'not-for-worker' }
  stt.push(input)
  input.samples.fill(0)
  expect(old.postMessage).toHaveBeenCalledTimes(1)
  await send(old)
  expect(old.postMessage).toHaveBeenLastCalledWith({ frames: [frame], behind: false }, expect.any(Array))
  for (let i = 0; i < 70; i++) stt.push(frame)
  expect(old.postMessage).toHaveBeenCalledTimes(2)
  await send(old, [final])
  expect(old.postMessage).toHaveBeenLastCalledWith({ frames: Array(16).fill(frame), behind: true }, expect.any(Array))
  expect(events.slice(-2)).toEqual([
    { type: 'final', ...final },
    { type: 'utteranceEnd', at: 1000 },
  ])
  await stt.restart()
  expect(old.terminate).toHaveBeenCalledTimes(1)
  const fresh = await worker(1)
  await send(fresh)
  await send(old, [final])
  expect(events.filter((e) => e.type === 'final')).toHaveLength(1)
  expect(fresh.postMessage).toHaveBeenCalledTimes(1)
})
it.each(['erase', 'remove', 'message', 'dead', 'oversize', 'count', 'reply', 'corrupt'])(
  'fails visibly and terminates for %s',
  async (why) => {
    if (why === 'corrupt') await db.speechFiles.put({ path: modelFiles[1].path, bytes: new ArrayBuffer(3) })
    await stt.start()
    if (why !== 'corrupt') {
      const w = await worker()
      if (why === 'erase') await deleteAllData(db)
      if (why === 'remove') await removeModel(db)
      if (why === 'message') send(w, null)
      if (why === 'dead') w.onmessageerror?.(new MessageEvent('messageerror'))
      if (why === 'oversize') stt.push({ ...frame, samples: new Int16Array(480001) })
      if (why === 'count') for (let i = 0; i < 3001; i++) stt.push({ ...frame, samples: new Int16Array(1) })
      if (why === 'reply') {
        await send(w)
        vi.useFakeTimers()
        stt.push(frame)
        vi.advanceTimersByTime(30000)
        vi.useRealTimers()
      }
      await vi.waitFor(() => expect(w.terminate).toHaveBeenCalledTimes(1))
      send(w, [final])
    }
    await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: 'status', status: { kind: 'error' } }))
    expect(workers.length).toBe(why === 'corrupt' ? 0 : 1)
  },
)
it('stops during startup and rejects interrupted probes', async () => {
  await stt.start()
  await stt.stop()
  const c = new AbortController()
  const result = expect(checkLocal(db, c.signal)).rejects.toThrow()
  const w = await worker()
  expect(w.postMessage).toHaveBeenCalledWith(expect.objectContaining({ probe: true }), expect.any(Array))
  c.abort()
  await result
  expect(w.terminate).toHaveBeenCalledTimes(1)
  expect(workers).toHaveLength(1)
})
it('performs an explicit silent probe and releases it', async () => {
  const elapsed = checkLocal(db, new AbortController().signal)
  const w = await worker()
  send(w)
  expect(await elapsed).toBeGreaterThanOrEqual(0)
  expect(w.terminate).toHaveBeenCalledTimes(1)
})
it('rejects a response beyond the deadline before the timeout callback runs', async () => {
  const elapsed = checkLocal(db, new AbortController().signal)
  const w = await worker()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.now() + 31000)
  send(w)
  await expect(elapsed).rejects.toThrow()
})
it('checks removal before accepting a probe while its subscription is catching up', async () => {
  const elapsed = checkLocal(db, new AbortController().signal)
  const w = await worker()
  await removeModel(db)
  send(w)
  await expect(elapsed).rejects.toThrow()
})

it('drains queued and in-flight audio once on explicit finish, ignoring later input', async () => {
  await stt.start()
  const w = await worker()
  stt.push(frame)
  const pending = stt.finish()
  expect(stt.finish()).toBe(pending)
  stt.push(frame)
  await send(w)
  expect(w.postMessage).toHaveBeenLastCalledWith({ frames: [frame], behind: false }, expect.any(Array))
  await send(w, [final])
  expect(w.postMessage).toHaveBeenLastCalledWith({ frames: [], behind: false, finish: true }, [])
  const last = { ...final, text: 'また明日' }
  await send(w, [last])
  expect(await pending).toEqual({ lines: [final, last], incomplete: false })
  expect(events.some((e) => e.type === 'final')).toBe(false)
  expect(w.terminate).toHaveBeenCalledOnce()
})
it.each(['stop', 'timeout', 'failure'])('settles a pending finish on %s', async (reason) => {
  await stt.start()
  const w = await worker()
  await send(w)
  vi.useFakeTimers()
  const pending = stt.finish()
  if (reason === 'stop') await stt.stop()
  else if (reason === 'failure') await send(w, null)
  else vi.advanceTimersByTime(30000)
  expect(await pending).toBeUndefined()
  expect(w.terminate).toHaveBeenCalledOnce()
})
it('keeps confirmed speech if the final batch fails', async () => {
  await stt.start()
  const w = await worker()
  await send(w)
  stt.push(frame)
  const pending = stt.finish()
  await send(w, [final])
  await send(w, null)
  expect(await pending).toEqual({ lines: [final], incomplete: true })
})
