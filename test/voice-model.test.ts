import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AppDB, deleteAllData } from '../src/db'
import { DeliveryError, installModel, removeModel, voiceFile, voiceRevision } from '../src/stt/model'
import { checkVoice } from '../src/stt/voice-model'

const original = { ...voiceFile }
let db: AppDB
const get = vi.fn(async () =>
  Object.defineProperty(new Response('abc'), 'url', { value: 'https://huggingface.co/model' }),
)
const worker = { postMessage: vi.fn(), terminate: vi.fn(), onmessage: (_e: { data: unknown }) => {} }
const install = () => installModel(db, new AbortController().signal, () => {}, true)
beforeEach(async () => {
  db = new AppDB(crypto.randomUUID())
  await db.open()
  vi.stubGlobal('fetch', get)
  vi.stubGlobal(
    'Worker',
    vi.fn(function WorkerStub() {
      return worker
    }),
  )
  Object.assign(voiceFile, { size: 3, digest: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' })
})
afterEach(async () => {
  Object.assign(voiceFile, original)
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  await db.delete()
})
it('downloads only the pinned anonymous voice asset and isolates both stores', async () => {
  expect(original.size).toBe(27440182)
  await db.speechModel.put({ id: 'state', revision: 'keep' })
  await db.speechFiles.put({ path: 'keep', bytes: new ArrayBuffer(1) })
  await install()
  expect(get).toHaveBeenCalledExactlyOnceWith(
    'https://huggingface.co/arnoldatse/volutora-sound-models/resolve/' +
      voiceRevision +
      '/wespeaker-resnet34-fbank.onnx',
    expect.objectContaining({ credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' }),
  )
  await removeModel(db, true)
  expect(await db.speechFiles.count()).toBe(1)
  expect(await db.speechModel.count()).toBe(1)
  expect(await db.voiceFiles.count()).toBe(0)
  expect(await db.voiceModel.count()).toBe(0)
  await install()
  await removeModel(db)
  expect(await db.voiceFiles.count()).toBe(1)
  expect(await db.voiceModel.count()).toBe(1)
  await deleteAllData(db)
  expect(await db.voiceFiles.count()).toBe(0)
  expect(await db.voiceModel.count()).toBe(0)
})
it('rejects corrupted downloads and corrupted stored bytes before starting a worker', async () => {
  get.mockResolvedValueOnce(
    Object.defineProperty(new Response('bad'), 'url', { value: 'https://huggingface.co/model' }),
  )
  await expect(install()).rejects.toThrow(DeliveryError)
  expect(await db.voiceFiles.count()).toBe(0)
  await install()
  await db.voiceFiles.put({ path: voiceFile.path, bytes: new ArrayBuffer(3) })
  await expect(checkVoice(db, new AbortController().signal)).rejects.toThrow(DeliveryError)
  expect(Worker).not.toHaveBeenCalled()
})
it.each(['cancel', 'replace', 'delete', 'failure', 'ok'])('runs offline and releases the worker on %s', async (why) => {
  await install()
  const id = (await db.voiceModel.get('state'))?.generation
  const job = new AbortController()
  const result = checkVoice(db, job.signal).catch(() => null)
  await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledTimes(1))
  expect(get).toHaveBeenCalledTimes(1)
  if (why === 'cancel') job.abort()
  if (why === 'replace') await install()
  if (why === 'delete') await removeModel(db, true)
  if (why === 'failure' || why === 'ok') worker.onmessage({ data: why === 'ok' })
  expect(await result).toBe(why === 'ok' ? id : null)
  expect(worker.terminate).toHaveBeenCalledTimes(1)
})

it.each(['ok', 'overload', 'abort', 'noise', 'mixed'])(
  '§142 serializes capture, bounds queued PCM and terminates on %s',
  async (why) => {
    const { captureVoice } = await import('../src/stt/voice-capture')
    const stop = new AbortController()
    const vector = new Float32Array(256)
    const progress = vi.fn()
    const record = vi.fn(async ({ push, result }: import('../src/stt/voice-capture').VoiceCapture) => {
      push(new Int16Array(512))
      push(new Int16Array(512))
      expect(worker.postMessage).toHaveBeenCalledTimes(2)
      worker.onmessage({ data: 'quiet' })
      expect(worker.postMessage).toHaveBeenCalledTimes(3)
      if (why === 'overload') push(new Int16Array(48001))
      else if (why === 'abort') {
        stop.abort()
        expect(worker.terminate).toHaveBeenCalled()
        return '中止'
      } else worker.onmessage({ data: why === 'ok' ? vector : why })
      return result
    })
    const answer = captureVoice(new TextEncoder().encode('abc').buffer, false, stop.signal, progress, record)
    await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledOnce())
    expect(record).not.toHaveBeenCalled()
    worker.onmessage({ data: 'ready' })
    const value = await answer
    expect(progress).toHaveBeenCalledExactlyOnceWith('quiet')
    expect(value === vector).toBe(why === 'ok')
    expect(worker.terminate).toHaveBeenCalled()
  },
)
