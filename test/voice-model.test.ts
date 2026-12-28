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

it.each(['delete', 'model', 'stop', 'overflow', 'invalid', 'gap', 'manual', 'normal'])(
  '§143 isolates temporary evidence on %s',
  async (why) => {
    const { LiveVoice } = await import('../src/stt/live-voice')
    const { DEFAULT_SETTINGS } = await import('../src/config')
    const { BUILTIN_MODES } = await import('../src/modes')
    const mode = BUILTIN_MODES[0]!
    await db.modes.put(mode)
    await install()
    const generation = (await db.voiceModel.get('state'))!.generation!
    const vector = new Float32Array(256)
    vector[0] = 1
    const profile = {
      id: 'v',
      name: '仮名',
      modeId: mode.id,
      revision: voiceRevision,
      consentAt: 1,
      vector,
      self: false,
    }
    await db.voices.bulkPut([profile, { ...profile, id: 'v2', modeId: 'elsewhere', name: '別名' }])
    const changed = vi.fn(),
      failed = vi.fn()
    const live = new LiveVoice(changed, failed)
    live.start(db, { modeId: mode.id, modeName: mode.name, generation }, DEFAULT_SETTINGS)
    try {
      await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledTimes(1))
      worker.onmessage({ data: 'ready' })
      const frame = { at: 4000, samples: new Int16Array(48000), speaker: 'other' as const }
      live.push(frame)
      expect(worker.postMessage.mock.calls.at(-1)?.[0].frames[0].samples).not.toBe(frame.samples)
      live.push({ ...frame, at: 7000 })
      expect(worker.postMessage).toHaveBeenCalledTimes(2)
      const seg = { startMs: 1200, endMs: 3500, speaker: frame.speaker, text: 'テスト', at: 9000, id: 1 }
      const first = { startMs: 1200, endMs: 4200, speaker: frame.speaker, vector }
      const padded = { ...seg, id: 2, startMs: 1000 }
      const cloud = { ...seg, id: 3, startMs: 1000, endMs: 1216 }
      live.remember({ ...padded, voiceStartMs: 1200 }, [padded])
      live.remember(cloud, [cloud])
      const tab = { ...seg, id: 4, source: 'tab' as const }
      live.remember(tab, [tab])
      const second = { ...first, startMs: 4200, endMs: 7200 }
      live.remember({ ...seg, searchEpoch: why === 'invalid' ? -1 : 0 }, [seg])
      if (why === 'stop') live.stop()
      if (why === 'gap') live.gap()
      if (why === 'overflow') live.push({ ...frame, at: 7010, samples: new Int16Array(160) })
      worker.onmessage({ data: [first] })
      if (why !== 'gap') worker.onmessage({ data: [second] })
      const edited = new WeakSet([...(why === 'manual' ? [seg] : [])])
      live.refresh([seg, padded, cloud, tab], edited)
      expect(live.labels.has(4)).toBe(false)
      if (why === 'normal') {
        expect(live.labels.get(2)).toBe('仮名')
        expect(live.labels.has(3)).toBe(false)
      }
      expect(live.labels.get(1)).toBe(['normal', 'delete', 'model'].includes(why) ? '仮名' : undefined)
      if (why === 'delete') await db.voices.delete('v')
      if (why === 'model') await removeModel(db, true)
      if (['delete', 'model', 'overflow'].includes(why)) {
        await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1))
        expect(live.labels.size).toBe(0)
        expect(worker.terminate).toHaveBeenCalled()
      }
      expect(get).toHaveBeenCalledTimes(1)
    } finally {
      live.stop()
    }
  },
)

it.each([
  'first',
  'self',
  'replace',
  'rollover',
  'other-short',
  'same-name',
  'mixed',
  'another',
  'split',
  'evicted',
  'unassigned',
  'wrong-role',
  'short',
  'consent',
  'cancel',
  'stale',
  'overlap',
  'gap',
  'race',
  'exit',
])('§144 learns only confirmed manual speech: %s', async (why) => {
  const { LiveVoice } = await import('../src/stt/live-voice')
  const { DEFAULT_SETTINGS } = await import('../src/config')
  const { BUILTIN_MODES } = await import('../src/modes')
  const mode = BUILTIN_MODES.find((m) => m.id === 'conversation')!
  await db.modes.put(mode)
  await install()
  const generation = (await db.voiceModel.get('state'))!.generation!
  const vector = new Float32Array(256),
    different = new Float32Array(256)
  vector[0] = different[1] = 1
  const profile = {
    id: 'v',
    name: why === 'another' ? '別人' : '例',
    self: false,
    modeId: mode.id,
    vector: why === 'same-name' ? different : vector,
    revision: voiceRevision,
    consentAt: 1,
  }
  const old = ['replace', 'same-name', 'another', 'cancel'].includes(why)
  if (old) await db.voices.add(profile)
  const live = new LiveVoice(vi.fn(), vi.fn())
  live.start(db, { modeId: mode.id, modeName: mode.name, generation }, DEFAULT_SETTINGS)
  try {
    await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledOnce())
    worker.onmessage({ data: 'ready' })
    const self = why === 'self' || why === 'short',
      n = why === 'self' ? 30 : why === 'short' ? 29 : why === 'other-short' ? 4 : 5
    for (let i = 0; i < n; i++) {
      const at = 3000 * (i + 1)
      live.push({ at, speaker: 'unknown', samples: new Int16Array(48000) })
      worker.onmessage({
        data: [
          {
            startMs: at - 3000,
            endMs: at,
            speaker: why === 'wrong-role' ? 'self' : 'unknown',
            vector: why === 'mixed' && i === 2 ? different : vector.slice(),
          },
        ],
      })
    }
    const a = { id: 1, speaker: 'unknown' as const, at: 1, startMs: 0, endMs: 7600, text: '発言' }
    const b = { ...a, id: 2, startMs: a.endMs, endMs: n * 3000 }
    const c = { ...b, id: 3 }
    const segments = [a, b, c]
    live.remember(a, [a])
    live.remember(b, [b, c])
    const job = new AbortController()
    let active = true
    const confirm = vi.fn(
      async ({
        saving,
        who,
        seconds,
        replacing,
      }: Parameters<import('../src/stt/learn-voice').VoiceConfirmation>[0]) => {
        expect(who).toContain('話者2')
        expect(seconds).toBe(n * 3)
        expect(replacing).toBe(old)
        if (why === 'exit') job.abort()
        if (why === 'evicted') segments.shift()
        if (why === 'stale') active = false
        if (why === 'overlap') segments.push({ ...a, id: 4 })
        if (why === 'gap') live.gap()
        if (why === 'rollover' && saving) {
          for (let i = n; i <= 40; i++) {
            const at = (i + 1) * 3000
            live.push({ at, speaker: 'unknown', samples: new Int16Array(48000) })
            worker.onmessage({ data: [{ startMs: at - 3000, endMs: at, speaker: 'unknown', vector: vector.slice() }] })
          }
        }
        if (why === 'race' && saving) await db.voices.add({ ...profile, name: '別の登録' })
        return why !== 'consent' && !(saving && why === 'cancel')
      },
    )
    const result = live.learn({
      ids: new Set(why === 'split' ? [1, 2] : [1, 2, 3]),
      self,
      name: '例',
      number: 2,
      segments: () => segments,
      assigned: () => why !== 'unassigned',
      signal: job.signal,
      active: () => active,
      confirm,
    })
    const success = ['first', 'self', 'replace'].includes(why)
    const message = await result.catch(() => '失敗')
    expect(message.includes('登録し、')).toBe(success)
    expect(confirm).toHaveBeenCalledTimes(
      success || ['cancel', 'race', 'rollover'].includes(why)
        ? 2
        : ['evicted', 'stale', 'consent', 'overlap', 'gap', 'exit'].includes(why)
          ? 1
          : 0,
    )
    const rows = await db.voices.toArray()
    expect(rows).toHaveLength(success || old || why === 'race' ? 1 : 0)
    if (success) {
      expect(rows[0]).toMatchObject({ self, name: self ? '自分' : '例', vector, modeId: mode.id })
      expect(rows[0]?.id).not.toBe('v')
    } else if (rows.length) expect(rows[0]).toEqual(why === 'race' ? { ...profile, name: '別の登録' } : profile)
    expect(get).toHaveBeenCalledOnce()
  } finally {
    live.stop()
  }
})
