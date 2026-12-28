import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { editRecordEndpoint, newSttRecord, validateSttRecord } from '../src/config'
import { SONIOX_URL } from '../src/providers'
import { sdkTarget } from '../src/stt/deepgram'
import { createStt, testSttConnection } from '../src/stt/soniox'
import type { SttEvent } from '../src/stt/types'
import { translationSttRecord } from '../src/translate/controller'

const sockets: Socket[] = []
class Socket extends EventTarget {
  static OPEN = 1
  readyState = 0
  sent: (string | Uint8Array)[] = []
  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {
    super()
    sockets.push(this)
  }
  send(data: string | Uint8Array) {
    this.sent.push(data)
  }
  close() {
    this.readyState = 3
  }
  async open() {
    this.readyState = 1
    this.dispatchEvent(new Event('open'))
    await vi.advanceTimersByTimeAsync(0)
  }
  message(body: unknown) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(body) }))
  }
  get config() {
    return JSON.parse(String(this.sent[0]))
  }
}
const events: SttEvent[] = []
const record = editRecordEndpoint(newSttRecord('soniox', 's'), SONIOX_URL, 'test-fixture')
const frame = {
  speaker: 'other' as const,
  samples: new Int16Array(1600),
  at: 1000,
  translationEpoch: 2,
  searchEpoch: 3,
}
const token = { text: '例', start_ms: 0, end_ms: 100, is_final: true, language: 'ja' }
const engine = (r = record) => createStt(r, (e) => events.push(e))
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', Socket)
  vi.stubGlobal('fetch', vi.fn())
  sockets.length = events.length = 0
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('sends only the bound key as protocol and PCM as little endian, closes on stop', async () => {
  const e = engine()
  await e.start()
  e.push({ ...frame, samples: Int16Array.of(1, -1) })
  const ws = sockets[0]!
  expect(ws.url).toBe(SONIOX_URL)
  expect(ws.protocols).toEqual(['soniox-api-key', 'test-fixture'])
  await ws.open()
  expect(ws.config).toMatchObject({
    audio_format: 'pcm_s16le',
    sample_rate: 16000,
    num_channels: 1,
    model: 'stt-rt-v6',
    language_hints: ['ja'],
    language_hints_strict: true,
  })
  expect(String(ws.sent[0])).not.toMatch(/test-fixture|Epoch|speakerRole/)
  expect(ws.sent[1]).toEqual(new Uint8Array([1, 0, 255, 255]))
  await e.stop()
  const n = events.length
  ws.message({ tokens: [token] })
  expect(events.length).toBe(n)
  expect(fetch).not.toHaveBeenCalled()
  expect(ws.readyState).toBe(3)
})
it('never crosses STT presets or accepts a different path or key origin', async () => {
  const dg = editRecordEndpoint(newSttRecord('deepgram', 'd'), 'wss://api.deepgram.com/v1', 'example')
  for (const r of [
    { ...record, presetId: 'deepgram' },
    { ...dg, presetId: 'soniox' },
    { ...record, presetId: 'unknown' },
    { ...record, endpoint: { ...record.endpoint, keyOrigin: dg.endpoint.keyOrigin } },
    { ...record, endpoint: { ...record.endpoint, baseUrl: SONIOX_URL + '/other' } },
  ]) {
    expect(validateSttRecord(r).length).toBeGreaterThan(0)
    expect(sdkTarget(r)).toBeNull()
    expect((await testSttConnection(r)).result).toBe('config')
    const e = engine(r)
    await e.start()
    await e.stop()
  }
  expect(sockets).toHaveLength(0)
})
it('maps role, capture boundaries, partials, languages and endpoint through the SDK', async () => {
  const e = engine({ ...record, languageMode: 'multi' })
  await e.start()
  const ws = sockets[0]!
  await ws.open()
  e.push(frame)
  e.push({ ...frame, speaker: 'self', at: 1100, translationEpoch: 4, searchEpoch: 5 })
  ws.message({
    tokens: [
      { ...token, is_final: false },
      { ...token, text: '自分', start_ms: 100, end_ms: 180, is_final: false },
    ],
  })
  expect(events.at(-1)).toMatchObject({
    type: 'partial',
    text: '自分',
    speaker: 'self',
    searchEpoch: 5,
    translationEpoch: 4,
  })
  ws.message({ tokens: [{ ...token, is_final: false }] })
  expect(events.at(-1)).toMatchObject({ type: 'partial', speaker: 'other', text: '例' })
  ws.message({
    tokens: [
      token,
      { ...token, start_ms: 100, end_ms: 160 },
      { ...token, text: ' hello', language: 'en', start_ms: 160, end_ms: 190 },
      { text: '<end>' },
    ],
  })
  ws.message({ tokens: [{ text: '<end>' }] })
  expect(events.filter((v) => v.type === 'final')).toMatchObject([
    { text: '例', speaker: 'other', language: 'ja', startMs: 900, translationEpoch: 2, searchEpoch: 3 },
    { text: '例', speaker: 'self', language: 'ja', startMs: 1000, translationEpoch: 4, searchEpoch: 5 },
    { text: 'hello', speaker: 'self', language: 'en', startMs: 1060 },
  ])
  expect(events.filter((v) => v.type === 'utteranceEnd')).toEqual([{ type: 'utteranceEnd', at: 1090 }])
  ws.message({ tokens: [{ text: 'missing', is_final: true }] })
  expect(events.at(-1)).toMatchObject({ type: 'final', translationEpoch: -1, searchEpoch: -1 })
  await e.stop()
})
it('forces automatic hints for translation and respects strict conversation hints', async () => {
  const r = { ...record, languageMode: 'multi' as const, spokenLanguages: ['ko', 'fr'], restrictLanguages: true }
  for (const item of [r, translationSttRecord(r)]) {
    const e = engine(item)
    await e.start()
    const ws = sockets.at(-1)!
    await ws.open()
    expect(ws.config.language_hints).toEqual(item === r ? ['ko', 'fr'] : ['ja', 'en'])
    expect(ws.config.language_hints_strict).toBe(item === r)
    await e.stop()
  }
})
it.each([400, 401, 402, 403, 429])('ends on %s without exposing provider data', async (error_code) => {
  const e = engine()
  await e.start()
  await sockets[0]!.open()
  sockets[0]!.message({ error_code, error_message: 'test-fixture' })
  await vi.advanceTimersByTimeAsync(60000)
  expect(sockets.length).toBe(1)
  expect(events.at(-1)).toMatchObject({ status: { kind: 'error' } })
  expect(JSON.stringify(events)).not.toContain('test-fixture')
  await e.stop()
})
it.each([{ error_code: 503 }, { finished: true }])('limits retry cycles for %j', async (message) => {
  const e = engine()
  await e.start()
  for (let i = 0; i < 5; i++) {
    const ws = sockets[i]!
    await ws.open()
    ws.message(message)
    await vi.advanceTimersByTimeAsync(10000)
  }
  expect(events.at(-1)).toMatchObject({ status: { kind: 'gaveUp' } })
  expect(sockets).toHaveLength(5)
  await e.restart()
  expect(sockets).toHaveLength(6)
  await e.stop()
  await vi.advanceTimersByTimeAsync(60000)
  expect(sockets).toHaveLength(6)
})
it('bounds the initial and unacknowledged audio queues, resumes on progress and recycles a stall', async () => {
  const e = engine()
  await e.start()
  for (let i = 0; i < 55; i++) e.push(frame)
  expect(e.droppedFrames).toBe(5)
  const ws = sockets[0]!
  await ws.open()
  e.push(frame)
  expect(ws.sent.length).toBe(51)
  await vi.advanceTimersByTimeAsync(4000)
  ws.message({ total_audio_proc_ms: 100, tokens: [] })
  expect(ws.sent.filter((v) => typeof v !== 'string')).toHaveLength(51)
  e.push(frame)
  await vi.advanceTimersByTimeAsync(5600)
  expect(ws.readyState).toBe(3)
  expect(sockets).toHaveLength(2)
  await sockets[1]!.open()
  expect(sockets[1]!.sent).toHaveLength(2)
  await e.stop()
})
it('requires a result, sends only synthetic silence, and closes the probe', async () => {
  const p = testSttConnection(record)
  const ws = sockets[0]!
  await ws.open()
  expect(ws.sent[1]).toEqual(new Uint8Array(16000))
  expect(ws.sent[2]).toBe('')
  ws.message({ tokens: [], total_audio_proc_ms: 500 })
  expect((await p).result).toBe('ok')
  expect(ws.readyState).toBe(3)
  const timeout = testSttConnection(record)
  await sockets[1]!.open()
  await vi.advanceTimersByTimeAsync(12000)
  expect((await timeout).result).toBe('timeout')
  expect(sockets[1]!.readyState).toBe(3)
})
it('keeps a live socket open across microphone gaps, then stops its timer', async () => {
  const e = engine()
  await e.start()
  const ws = sockets[0]!
  await ws.open()
  await vi.advanceTimersByTimeAsync(8000)
  expect(ws.sent.slice(1)).toEqual(Array(2).fill('{"type":"keepalive"}'))
  await e.stop()
  await vi.advanceTimersByTimeAsync(12000)
  expect(ws.sent).toHaveLength(3)
  expect(vi.getTimerCount()).toBe(0)
})
it('does not authorize token spans beyond submitted audio', async () => {
  const e = engine()
  await e.start()
  await sockets[0]!.open()
  e.push(frame)
  sockets[0]!.message({ tokens: [{ ...token, end_ms: 100000 }] })
  expect(events.at(-1)).toMatchObject({ type: 'final', translationEpoch: -1, searchEpoch: -1 })
  await e.stop()
})
it('shows a quota-specific probe failure, never sending session audio', async () => {
  const p = testSttConnection(record)
  await sockets[0]!.open()
  sockets[0]!.message({ error_code: 429, error_message: 'fixture' })
  expect((await p).message).toContain('利用枠')
  expect(sockets[0]!.readyState).toBe(3)
})

it.each([
  [{ error_code: 403 }, 'auth', /キー/],
  [{ error_code: 400 }, 'config', /モデル/],
  [{ finished: true }, 'network', /./],
] as const)('rejects probe %j', async (body, result, pattern) => {
  const job = testSttConnection(record)
  await sockets[0]!.open()
  sockets[0]!.message(body)
  expect(await job).toMatchObject({ result, message: expect.stringMatching(pattern) })
})

it('ignores token language drift in Japanese and counts lost audio on disconnect', async () => {
  const e = engine()
  await e.start()
  const ws = sockets[0]!
  await ws.open()
  e.push(frame)
  e.push({ ...frame, at: 1100 })
  ws.message({
    tokens: [
      { ...token, end_ms: 40 },
      { ...token, text: '文', start_ms: 40, language: 'zh' },
    ],
    total_audio_proc_ms: 100,
  })
  ws.message({ error_code: 503 })
  expect(e.droppedFrames).toBe(1)
  expect(events.filter((x) => x.type === 'final')).toMatchObject([{ text: '例文' }])
  expect(events.find((x) => x.type === 'final')?.language).toBeUndefined()
  await e.stop()
})

it.each([true, false])('keeps unsent PCM across finished (with speech %s)', async (speech) => {
  const e = engine()
  await e.start()
  const ws = sockets[0]!
  await ws.open()
  for (let i = 0; i < 51; i++) e.push(frame)
  ws.message({ finished: true, total_audio_proc_ms: 5000, tokens: speech ? [token] : [] })
  expect(e.droppedFrames).toBe(0)
  expect(ws.sent.length).toBe(51)
  await vi.advanceTimersByTimeAsync(1100)
  await sockets[1]!.open()
  expect(sockets[1]!.sent.length).toBe(2)
  await e.stop()
})
it('joins word fragments until endpoint and bounds the wait without one', async () => {
  const e = engine()
  await e.start()
  const ws = sockets[0]!
  await ws.open()
  e.push(frame)
  ws.message({
    tokens: [
      { ...token, text: 'Beau' },
      { ...token, text: 'ty', is_final: false },
    ],
  })
  expect(events.at(-1)).toMatchObject({ type: 'partial', text: 'Beauty' })
  ws.message({ tokens: [{ ...token, text: 'tiful' }, { text: '<end>' }] })
  expect(events.filter((x) => x.type === 'final')).toMatchObject([{ text: 'Beautiful' }])
  ws.message({ tokens: [token] })
  await vi.advanceTimersByTimeAsync(1000)
  expect(events.at(-1)).toMatchObject({ type: 'final', text: '例' })
  await e.stop()
})
it('explains an opaque online handshake failure', async () => {
  const p = testSttConnection(record, { online: () => true })
  sockets[0]!.dispatchEvent(new Event('error'))
  expect((await p).message).toMatch(/キー.*通信/)
})
it('accepts a sub-millisecond rounded acknowledgement without replaying audio', async () => {
  const e = engine()
  await e.start()
  const ws = sockets[0]!
  await ws.open()
  e.push({ ...frame, samples: new Int16Array(1599) })
  ws.message({ tokens: [], total_audio_proc_ms: 100 })
  ws.message({ error_code: 503 })
  expect(e.droppedFrames).toBe(0)
  await e.stop()
})
it('drains only confirmed local text once and cancels its timer', async () => {
  const e = engine()
  await e.start()
  const ws = sockets[0]!
  await ws.open()
  e.push(frame)
  ws.message({ tokens: [token, { ...token, text: '仮', is_final: false }] })
  expect(e.takeFinal?.()?.text).toBe('例')
  expect(e.takeFinal?.()).toBeUndefined()
  await e.stop()
  await vi.advanceTimersByTimeAsync(2000)
  expect(events.filter((x) => x.type === 'final')).toHaveLength(0)
})

it('keeps the next provisional phrase across an endpoint', async () => {
  const e = engine()
  await e.start()
  const ws = sockets[0]!
  await ws.open()
  e.push(frame)
  ws.message({ tokens: [token, { text: '<end>' }, { ...token, text: '次', is_final: false }] })
  expect(events.at(-1)).toMatchObject({ type: 'partial', text: '次' })
  await e.stop()
})
it('accepts a terminal probe response that confirms the submitted silence', async () => {
  const p = testSttConnection(record)
  const ws = sockets[0]!
  await ws.open()
  ws.message({ tokens: [], finished: true, total_audio_proc_ms: 500 })
  expect((await p).result).toBe('ok')
})
it('uses an idle timeout across fragments and keeps decimal digits together', async () => {
  const e = engine()
  await e.start()
  const ws = sockets[0]!
  await ws.open()
  e.push(frame)
  for (const text of ['Beau', 'tiful 3.', '14']) {
    ws.message({ tokens: [{ ...token, text }] })
    await vi.advanceTimersByTimeAsync(600)
  }
  await vi.advanceTimersByTimeAsync(400)
  expect(events.filter((x) => x.type === 'final')).toMatchObject([{ text: 'Beautiful 3.14' }])
  await e.stop()
})

it('transfers only unsent audio on an ACK stall and never replays it after reconnect (§117)', async () => {
  const e = engine()
  await e.start()
  await sockets[0]!.open()
  for (let i = 0; i < 50; i++) e.push(frame)
  const pending = { ...frame, samples: new Int16Array(1600).fill(8), at: 6000 }
  e.push(pending)
  await vi.advanceTimersByTimeAsync(5000)
  expect(e.takeUnsent?.()).toEqual([pending])
  expect(e.takeUnsent?.()).toEqual([])
  await vi.advanceTimersByTimeAsync(1000)
  await sockets[1]!.open()
  expect(sockets[1]!.sent.filter((v) => typeof v !== 'string')).toHaveLength(0)
  await e.stop()
})
it('keeps unsent followers when an ACK drain throws (§117)', async () => {
  const e = engine()
  await e.start()
  const ws = sockets[0]!
  await ws.open()
  for (let i = 0; i < 50; i++) e.push(frame)
  for (let i = 1; i <= 3; i++) e.push({ ...frame, at: i })
  vi.spyOn(ws, 'send').mockImplementationOnce(() => {
    throw new Error()
  })
  ws.message({ tokens: [], total_audio_proc_ms: 400 })
  await vi.advanceTimersByTimeAsync(0)
  expect(e.takeUnsent?.().map((f) => f.at)).toEqual([2, 3])
  await e.stop()
})
it('transfers the remaining queue before giving up (§117)', async () => {
  let count = 0
  const e = createStt(record, (x) => {
    if (x.type === 'status' && x.status.kind === 'gaveUp') count = e.takeUnsent?.().length ?? 0
  })
  await e.start()
  for (let i = 0; i < 5; i++) {
    const ws = sockets[i]!
    await ws.open()
    if (i === 4) for (let j = 0; j < 51; j++) e.push(frame)
    ws.message({ error_code: 503 })
    await vi.advanceTimersByTimeAsync(10000)
  }
  expect(count).toBe(1)
  await e.stop()
})

it('keeps both sides of a remote sample gap distinct', async () => {
  const e = engine()
  await e.start()
  const ws = sockets[0]!
  await ws.open()
  for (const at of [1000, 1080]) e.push({ ...frame, samples: new Int16Array(640), at, sampleTimed: true })
  for (const start of [0, 40])
    ws.message({ tokens: [{ ...token, start_ms: start, end_ms: start + 40 }, { text: '<end>' }] })
  expect(events.filter((v) => v.type === 'final')).toMatchObject([
    { startMs: 960, endMs: 1000 },
    { startMs: 1040, endMs: 1080 },
  ])
  await e.stop()
})
