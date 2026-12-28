import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { editRecordEndpoint, newSttRecord, type SttRecord } from '../src/config'
import type { Speaker } from '../src/db'
import { STATUS_TEXT } from '../src/status'
import { sttStatusLine } from '../src/stt/check'
import {
  AudioTimeline,
  baseLanguage,
  connectArgs,
  createDeepgramStt,
  dominantLanguage,
  isServiceFailure,
  KEEPALIVE_MS,
  MAX_BUFFERED_BYTES,
  normalizeText,
  STT_TEST_MESSAGE,
  sdkTarget,
  testSttConnection,
} from '../src/stt/deepgram'
import type { PcmFrame, SttEvent, SttStatus } from '../src/stt/types'
import { fakeSdk } from './helpers/fakeDeepgram'

const KEY = 'test-key-deepgram-0000'
const rec = (over: Partial<SttRecord> = {}): SttRecord => ({
  ...editRecordEndpoint(newSttRecord('deepgram', 'stt-1'), 'wss://api.deepgram.com/v1', KEY),
  ...over,
})

function frame(n: number, speaker: Speaker = 'other', fill = 1): PcmFrame {
  return { samples: new Int16Array(n).fill(fill), speaker, at: Date.now() }
}

function setup(record = rec()) {
  const sdk = fakeSdk()
  const events: SttEvent[] = []
  const engine = createDeepgramStt(record, (e) => events.push(e), sdk.factory)
  const statuses = () => events.filter((e) => e.type === 'status').map((e) => (e as { status: SttStatus }).status)
  const kinds = () => statuses().map((s) => s.kind)
  return { sdk, events, engine, statuses, kinds }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(1_700_000_000_000)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('key ↔ host binding', () => {
  it('uses only credentialFor() and the same origin for the SDK base URL', () => {
    expect(sdkTarget(rec())).toEqual({ apiKey: KEY, baseUrl: 'wss://api.deepgram.com' })
  })
  it.each([KEY, 'ab'.repeat(20), 'G2RM_' + 'a'.repeat(43)])('§145 excludes credentials from URL models %#', (model) => {
    expect(sdkTarget({ ...rec(), model })).toBeNull()
  })
  it('refuses a key bound to another origin', () => {
    const r = rec()
    expect(sdkTarget({ ...r, endpoint: { ...r.endpoint, keyOrigin: 'wss://evil.example' } })).toBeNull()
    expect(sdkTarget({ ...r, endpoint: { ...r.endpoint, baseUrl: 'wss://evil.example/v1' } })).toBeNull()
  })
  it('refuses a non-whitelisted origin even with a bound key', () => {
    const r = editRecordEndpoint(newSttRecord('deepgram', 'x'), 'wss://stt.example.com/v1', KEY)
    expect(sdkTarget(r)).toBeNull()
  })
  it('missing key → status error, no client is created', async () => {
    const r = newSttRecord('deepgram', 'x')
    const { sdk, engine, statuses } = setup(r)
    await engine.start()
    expect(sdk.targets).toHaveLength(0)
    expect(statuses()).toEqual([{ kind: 'error', reason: 'キーを入れ直してください' }])
    engine.push(frame(160))
    expect(engine.droppedFrames).toBe(0)
  })
  it('status/events never contain the key or the URL', async () => {
    const { sdk, engine, events } = setup()
    await engine.start()
    for (let i = 0; i < 5; i++) sdk.last.errorFail(401)
    const dump = JSON.stringify(events)
    expect(dump).not.toContain(KEY)
    expect(dump).not.toContain('deepgram.com')
  })
})

describe('connect options', () => {
  it('ja / pinned / multi and 16 kHz linear16 mono', () => {
    expect(connectArgs(rec())).toMatchObject({
      language: 'ja',
      encoding: 'linear16',
      sample_rate: 16000,
      channels: 1,
      model: 'nova-3',
    })
    expect(connectArgs(rec({ languageMode: 'pinned', pinnedLanguage: 'en' })).language).toBe('en')
    expect(connectArgs(rec({ languageMode: 'multi' })).language).toBe('multi')
  })
  it('passes our reconnect policy, abort signal and timeout to the SDK', async () => {
    const { sdk, engine } = setup()
    await engine.start()
    const a = sdk.last.args
    expect(typeof a.shouldReconnect).toBe('function')
    expect(a.abortSignal).toBeInstanceOf(AbortSignal)
    expect(a.connectionTimeoutInSeconds).toBe(10)
    expect(a.reconnectAttempts).toBe(Number.POSITIVE_INFINITY)
    expect(sdk.last.connectCalls).toBe(1)
  })
  it('SDK refusing to create the socket → error status, no retry loop', async () => {
    const { sdk, engine, kinds } = setup()
    sdk.failConnect = true
    await engine.start()
    expect(kinds()).toEqual(['connecting', 'error'])
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('recovery budget wiring (SPEC §9)', () => {
  it('open-without-Results close cycles give up after 5 and stop reconnecting (A7)', async () => {
    const { sdk, engine, kinds } = setup()
    await engine.start()
    const s = sdk.last
    for (let i = 1; i <= 4; i++) {
      s.open()
      vi.advanceTimersByTime(2000)
      expect(s.serverClose(1011)).toBe(true)
    }
    s.open()
    expect(s.serverClose(1011)).toBe(false)
    expect(s.aborted).toBe(true)
    expect(kinds().at(-1)).toBe('gaveUp')
    expect(sdk.sockets).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
    // Frames while gaveUp are dropped, not queued.
    engine.push(frame(1600))
    expect(engine.droppedFrames).toBe(0)
  })

  it('sttService (SPEC §5.8): a server-error close is its own cause; same budget as network', async () => {
    const { sdk, engine, statuses } = setup()
    await engine.start()
    const s = sdk.last
    s.open()
    expect(s.serverClose(1011, 'Deepgram did not provide a response message within the timeout window.')).toBe(true)
    expect(statuses().at(-1)).toEqual({ kind: 'reconnecting', failedCycles: 1, cause: 'service' })
    expect(sttStatusLine(statuses().at(-1) as SttStatus)).toEqual({ severity: 'warn', text: STATUS_TEXT.sttService })
    // Client-side 1011 (no audio from us) and a plain network drop stay network.
    s.open()
    s.serverClose(1011, 'NET-0001')
    expect(statuses().at(-1)).toMatchObject({ cause: 'network' })
    s.open()
    s.serverClose(1006)
    expect(statuses().at(-1)).toMatchObject({ cause: 'network' })
    expect(sttStatusLine(statuses().at(-1) as SttStatus)?.text).toBe(STATUS_TEXT.reconnecting)
    // Handshake 5xx (synthetic close, then error with status): counted once, relabelled service.
    s.errorFail(502)
    expect(statuses().at(-1)).toEqual({ kind: 'reconnecting', failedCycles: 4, cause: 'service' })
    // Budget unchanged: the 5th failed cycle gives up as for network failures.
    s.open()
    expect(s.serverClose(1013)).toBe(false)
    expect(statuses().at(-1)?.kind).toBe('gaveUp')
  })

  it('isServiceFailure: 5xx status and 1011–1014 closes; client-side Deepgram reasons excluded', () => {
    expect(isServiceFailure({ statusCode: 503 })).toBe(true)
    expect(isServiceFailure({ statusCode: 401 })).toBe(false)
    for (const code of [1011, 1012, 1013, 1014]) expect(isServiceFailure({ code })).toBe(true)
    expect(isServiceFailure({ code: 1006 })).toBe(false)
    expect(isServiceFailure({ code: 1000 })).toBe(false)
    expect(isServiceFailure({ code: 1011, reason: 'NET-0002' })).toBe(false)
    expect(isServiceFailure({ code: 1011, reason: 'no_audio_timeout' })).toBe(false)
    expect(isServiceFailure(undefined)).toBe(false)
  })

  it('error-path failures (close + error in one run) count once each', async () => {
    const { sdk, engine, statuses } = setup()
    await engine.start()
    for (let i = 1; i <= 4; i++) expect(sdk.last.errorFail()).toBe(true)
    expect(statuses().at(-1)).toEqual({ kind: 'reconnecting', failedCycles: 4, cause: 'network' })
    expect(sdk.last.errorFail()).toBe(false)
    expect(statuses().at(-1)?.kind).toBe('gaveUp')
  })

  it('gives up 60 s into recovery when no connection opens, even with few failures', async () => {
    const { sdk, engine, kinds } = setup()
    await engine.start()
    sdk.last.errorFail()
    vi.advanceTimersByTime(30_000)
    sdk.last.errorFail()
    vi.advanceTimersByTime(29_999)
    expect(kinds().at(-1)).toBe('reconnecting')
    vi.advanceTimersByTime(1)
    expect(kinds().at(-1)).toBe('gaveUp')
    expect(sdk.last.aborted).toBe(true)
  })

  it('an open stream with 90 s of silence then speech never gives up (A28)', async () => {
    const { sdk, engine, events, kinds } = setup()
    await engine.start()
    const s = sdk.last
    s.open()
    for (let i = 0; i < 90; i++) vi.advanceTimersByTime(1000)
    expect(kinds()).toEqual(['connecting', 'listening'])
    expect(s.json.filter((m) => (m as { type: string }).type === 'KeepAlive').length).toBeGreaterThan(10)
    engine.push(frame(1600))
    s.results('こんにちは', { final: true, speechFinal: true })
    expect(events.some((e) => e.type === 'final' && e.text === 'こんにちは')).toBe(true)
    expect(kinds()).not.toContain('gaveUp')
    expect(kinds()).not.toContain('reconnecting')
  })

  it('a reconnected stream that stays open in silence is healthy (open time is not recovery time)', async () => {
    const { sdk, engine, kinds } = setup()
    await engine.start()
    const s = sdk.last
    s.errorFail()
    s.errorFail()
    s.open()
    vi.advanceTimersByTime(120_000)
    expect(kinds()).not.toContain('gaveUp')
    s.results('', { final: true })
    expect(s.serverClose(1006)).toBe(true)
    expect(kinds().at(-1)).toBe('reconnecting')
  })

  it('Results reset the failure count', async () => {
    const { sdk, engine, statuses } = setup()
    await engine.start()
    const s = sdk.last
    for (let i = 0; i < 4; i++) s.errorFail()
    s.open()
    s.results('', { final: false })
    expect(s.serverClose(1006)).toBe(true)
    expect(statuses().at(-1)).toEqual({ kind: 'reconnecting', failedCycles: 0, cause: 'network' })
  })

  it('restart() after gaveUp opens a fresh connection with a full budget', async () => {
    const { sdk, engine, statuses } = setup()
    await engine.start()
    for (let i = 0; i < 5; i++) sdk.last.errorFail()
    await engine.restart()
    expect(sdk.sockets).toHaveLength(2)
    expect(sdk.last.aborted).toBe(false)
    expect(statuses().at(-1)).toEqual({ kind: 'connecting' })
    sdk.last.errorFail()
    expect(statuses().at(-1)).toEqual({ kind: 'reconnecting', failedCycles: 1, cause: 'network' })
  })

  it('stop() closes, aborts, clears timers and ignores late SDK events', async () => {
    const { sdk, engine, events } = setup()
    await engine.start()
    const s = sdk.last
    s.open()
    await engine.stop()
    expect(s.aborted).toBe(true)
    expect(s.closed).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    const n = events.length
    s.results('late', { final: true })
    s.handlers.close?.({ code: 1006 })
    expect(events.length).toBe(n)
    expect(events.at(-1)).toEqual({ type: 'status', status: { kind: 'idle' } })
  })
})

describe('audio path', () => {
  it('queues frames while connecting and flushes them in order as s16le bytes on open', async () => {
    const { sdk, engine } = setup()
    await engine.start()
    engine.push({ samples: Int16Array.of(1, -2), speaker: 'other', at: Date.now() })
    engine.push({ samples: Int16Array.of(0x7fff), speaker: 'other', at: Date.now() })
    expect(sdk.last.sent).toHaveLength(0)
    sdk.last.open()
    expect(sdk.last.sent.map((b) => [...b])).toEqual([
      [1, 0, 0xfe, 0xff],
      [0xff, 0x7f],
    ])
    engine.push({ samples: Int16Array.of(-32768), speaker: 'self', at: Date.now() })
    expect([...(sdk.last.sent[2] ?? [])]).toEqual([0, 0x80])
  })

  it('bounds the connecting queue (oldest dropped, counted)', async () => {
    const { sdk, engine } = setup()
    await engine.start()
    for (let i = 0; i < 60; i++) engine.push(frame(1600)) // 6 s of audio, cap is 5 s
    expect(engine.droppedFrames).toBe(10)
    sdk.last.open()
    expect(sdk.last.sent).toHaveLength(50)
  })

  it('stalled uplink: past the buffered-audio budget frames are dropped and the connection is recycled', async () => {
    const { sdk, engine, statuses, events } = setup()
    await engine.start()
    const s = sdk.last
    s.open()
    s.results('話し中', { final: true }) // a healthy connection had Results
    s.stalled = true
    // 100 ms frames = 3200 bytes; 5 s budget = 50 frames buffered, the 52nd push finds it exceeded.
    for (let i = 0; i < 51; i++) engine.push(frame(1600))
    expect(s.socket.bufferedAmount).toBeGreaterThan(MAX_BUFFERED_BYTES)
    expect(s.reconnects).toBe(0)
    const sentBefore = s.sent.length
    engine.push(frame(1600))
    expect(s.sent.length).toBe(sentBefore)
    expect(engine.droppedFrames).toBe(1)
    expect(s.reconnects).toBe(1)
    expect(statuses().at(-1)).toEqual({ kind: 'reconnecting', failedCycles: 0, cause: 'network' })
    expect(events.filter((e) => e.type === 'status' && e.status.kind === 'reconnecting')).toHaveLength(1)
    // While reconnecting, frames wait in the bounded queue; the reopened socket gets them.
    s.stalled = false
    engine.push(frame(1600))
    s.open()
    expect(statuses().at(-1)).toEqual({ kind: 'listening' })
    expect(s.sent.length).toBe(sentBefore + 1)
  })

  it('a stall that keeps recurring without Results ends in gaveUp (budget applies)', async () => {
    const { sdk, engine, statuses } = setup()
    await engine.start()
    const s = sdk.last
    s.stalled = true
    for (let cycle = 0; cycle < 5; cycle++) {
      s.open()
      for (let i = 0; i < 52; i++) engine.push(frame(1600))
    }
    expect(statuses().at(-1)?.kind).toBe('gaveUp')
    expect(s.aborted).toBe(true)
  })

  it('sends a KeepAlive only after no audio for a while', async () => {
    const { sdk, engine } = setup()
    await engine.start()
    sdk.last.open()
    for (let t = 0; t < 10_000; t += 100) {
      engine.push(frame(1600))
      vi.advanceTimersByTime(100)
    }
    expect(sdk.last.json).toHaveLength(0)
    vi.advanceTimersByTime(KEEPALIVE_MS + 2000)
    expect(sdk.last.json).toContainEqual({ type: 'KeepAlive' })
  })
})

describe('results mapping', () => {
  async function opened() {
    const ctx = setup()
    await ctx.engine.start()
    ctx.sdk.last.open()
    return ctx
  }

  it('partial → final → one utteranceEnd (speech_final then UtteranceEnd)', async () => {
    const { sdk, engine, events } = await opened()
    engine.push(frame(16000, 'other'))
    sdk.last.results('今 何時', { final: false, start: 0, duration: 0.5 })
    sdk.last.results('今 何時 です か？', { final: true, speechFinal: true, start: 0, duration: 1 })
    sdk.last.message({ type: 'UtteranceEnd', channel: [0], last_word_end: 1 })
    const data = events.filter((e) => e.type !== 'status' && e.type !== 'results')
    expect(data.map((e) => e.type)).toEqual(['partial', 'final', 'utteranceEnd'])
    expect(data[0]).toMatchObject({ text: '今何時', speaker: 'other' })
    expect(data[1]).toMatchObject({ text: '今何時ですか？', speaker: 'other' })
  })

  it('UtteranceEnd without speech_final still ends the utterance once', async () => {
    const { sdk, events } = await opened()
    sdk.last.results('はい', { final: true })
    sdk.last.message({ type: 'UtteranceEnd', channel: [0], last_word_end: 0.5 })
    sdk.last.message({ type: 'UtteranceEnd', channel: [0], last_word_end: 0.5 })
    expect(events.filter((e) => e.type === 'utteranceEnd')).toHaveLength(1)
  })

  it('a stale UtteranceEnd for a closed utterance does not end the next one early', async () => {
    const { sdk, events } = await opened()
    const ends = () => events.filter((e) => e.type === 'utteranceEnd')
    sdk.last.results('はい', { final: true, speechFinal: true, start: 0, duration: 2 })
    expect(ends()).toHaveLength(1)
    sdk.last.results('それで', { final: true, start: 2, duration: 1.5 })
    sdk.last.message({ type: 'UtteranceEnd', channel: [0], last_word_end: 1.9 })
    expect(ends()).toHaveLength(1)
    sdk.last.message({ type: 'UtteranceEnd', channel: [0], last_word_end: 3.4 })
    expect(ends()).toHaveLength(2)
  })

  it('UtteranceEnd with last_word_end -1 (already finalized) is ignored', async () => {
    const { sdk, events } = await opened()
    sdk.last.results('それで', { final: true, start: 0, duration: 1 })
    sdk.last.message({ type: 'UtteranceEnd', channel: [0], last_word_end: -1 })
    expect(events.filter((e) => e.type === 'utteranceEnd')).toHaveLength(0)
    sdk.last.results('はい', { final: true, speechFinal: true, start: 1, duration: 1 })
    expect(events.filter((e) => e.type === 'utteranceEnd')).toHaveLength(1)
  })

  it('stream time restarts per connection: an UtteranceEnd after a reconnect is not stale', async () => {
    const { sdk, events } = await opened()
    sdk.last.results('はい', { final: true, speechFinal: true, start: 100, duration: 2 })
    sdk.last.serverClose(1006)
    sdk.last.open()
    sdk.last.results('次', { final: true, start: 0, duration: 1 })
    sdk.last.message({ type: 'UtteranceEnd', channel: [0], last_word_end: 0.8 })
    expect(events.filter((e) => e.type === 'utteranceEnd')).toHaveLength(2)
  })

  it('refuses an expired sample position rather than borrowing the current epoch', () => {
    const t = new AudioTimeline()
    t.add(16000, 'other', 1000, 1)
    t.add(16000 * 302, 'other', 303000, 2)
    expect(t.translationEpoch(0.1)).toBe(-1)
    expect(t.translationEpoch(2)).toBe(2)
  })
  it('keeps search epochs independent of translation, including partials and unknown positions', async () => {
    const { sdk, engine, events } = await opened()
    engine.push({ ...frame(16000), translationEpoch: 2, searchEpoch: 3 })
    vi.advanceTimersByTime(1000)
    engine.push({ ...frame(16000), translationEpoch: 2, searchEpoch: 4 })
    sdk.last.results('Mixed.', { final: true, start: 0.5, duration: 1 })
    const words = [{ word: 'Next', start: 1, end: 1.25 }]
    sdk.last.results('Next', { final: false, start: 0.5, duration: 1, words })
    sdk.last.results('Next', { final: true, start: 0.5, duration: 1, words })
    sdk.last.results('Unknown', { final: true, start: 2.5, duration: 1 })
    expect(events.filter((e) => e.type === 'final').map((e) => e.searchEpoch)).toEqual([3, 4, -1])
    expect(events.find((e) => e.type === 'partial' && e.text === 'Next')).toMatchObject({ searchEpoch: 4 })
  })
  it('uses the first captured frame generation across a translation setting change', async () => {
    const { sdk, engine, events } = await opened()
    engine.push({ ...frame(16000), translationEpoch: 2 })
    vi.advanceTimersByTime(1000)
    engine.push({ ...frame(16000), translationEpoch: 3 })
    sdk.last.results('Mixed.', { final: true, start: 0.5, duration: 1 })
    sdk.last.results('Next.', { final: true, start: 1.5, duration: 0.5 })
    expect(events.filter((e) => e.type === 'final').map((e) => e.translationEpoch)).toEqual([2, 3])
  })
  it('keeps a 200 ms generation boundary exact across twenty 10 ms frames', () => {
    const t = new AudioTimeline()
    for (let i = 1; i <= 20; i++) t.add(160, 'other', 10 * i, 1)
    t.add(160, 'other', 210, 2)
    expect(t.translationEpoch(3199 / 16000)).toBe(1)
    expect(t.translationEpoch(0.2)).toBe(2)
  })
  it('uses the new generation at the first sample but not one sample earlier, even across speakers', async () => {
    const { sdk, engine, events } = await opened()
    engine.push({ ...frame(16000, 'self'), translationEpoch: 1 })
    vi.advanceTimersByTime(1000)
    engine.push({ ...frame(16000, 'other'), translationEpoch: 2 })
    const first = { word: 'Before', start: 1 - 1 / 16000, end: 1 }
    const next = { word: 'After', start: 1, end: 1.25 }
    const result = { final: true, start: 0, duration: 1.5 }
    sdk.last.results('Before', { ...result, words: [first] })
    sdk.last.results('After', { ...result, words: [next] })
    sdk.last.results('Before After', { ...result, words: [{ ...first, start: 0.75 }, next] })
    expect(events.filter((e) => e.type === 'final').map((e) => e.translationEpoch)).toEqual([1, 2, 1, 2])
  })
  it('speaker comes from the bridge speakerRole of the frames the result covers', async () => {
    const { sdk, engine, events } = await opened()
    engine.push(frame(16000, 'self'))
    sdk.last.results('はい', { final: true, start: 0, duration: 1 })
    expect(events.find((e) => e.type === 'final')).toMatchObject({ speaker: 'self' })
  })

  it('splits a final at a speaker change using word times', async () => {
    const { sdk, engine, events } = await opened()
    engine.push(frame(16000, 'self'))
    vi.advanceTimersByTime(1000)
    engine.push(frame(16000, 'other'))
    sdk.last.results('元気 です か 元気 です', {
      final: true,
      start: 0,
      duration: 2,
      words: [
        { word: '元気', start: 0.1, end: 0.4 },
        { word: 'です', start: 0.4, end: 0.6 },
        { word: 'か', punctuated_word: 'か？', start: 0.6, end: 0.8 },
        { word: '元気', start: 1.1, end: 1.4 },
        { word: 'です', start: 1.4, end: 1.7 },
      ],
    })
    const finals = events.filter((e) => e.type === 'final')
    expect(finals).toMatchObject([
      { text: '元気ですか？', speaker: 'self' },
      { text: '元気です', speaker: 'other' },
    ])
  })

  it('empty final clears a shown partial; a dropped connection clears it too', async () => {
    const { sdk, events } = await opened()
    sdk.last.results('あの', { final: false })
    sdk.last.results('', { final: true })
    expect(events.filter((e) => e.type === 'partial').map((e) => (e as { text: string }).text)).toEqual(['あの', ''])
    sdk.last.results('えっと', { final: false })
    sdk.last.serverClose(1006)
    expect(events.filter((e) => e.type === 'partial').at(-1)).toMatchObject({ text: '' })
  })

  it('emits a results event for every Results message (動作チェック input)', async () => {
    const { sdk, events } = await opened()
    sdk.last.results('', { final: true })
    sdk.last.results('はい', { final: true })
    expect(events.filter((e) => e.type === 'results')).toEqual([
      { type: 'results', isFinal: true, hasSpeech: false },
      { type: 'results', isFinal: true, hasSpeech: true },
    ])
  })
})

describe('helpers', () => {
  it('normalizeText removes spaces between Japanese tokens only', () => {
    expect(normalizeText(' 今日 は いい 天気 です ね 。 ')).toBe('今日はいい天気ですね。')
    expect(normalizeText('Hello  world')).toBe('Hello world')
    expect(normalizeText('iPhone を 買った')).toBe('iPhone を買った')
  })
  it('timeline maps stream time to wall time across queued frames', () => {
    const t = new AudioTimeline()
    t.add(16000, 'other', 10_000) // covers wall 9000..10000
    t.add(16000, 'self', 20_000) // late frame after a gap: 19000..20000
    expect(t.wallAt(0.5, 0)).toBe(9500)
    expect(t.wallAt(1.5, 0)).toBe(19_500)
    expect(t.speakerOver(0, 1)).toBe('other')
    expect(t.speakerOver(1, 2)).toBe('self')
  })
})

describe('connection test (SPEC §8)', () => {
  it('ok: opens, sends CloseStream, closes', async () => {
    const sdk = fakeSdk()
    const p = testSttConnection(rec(), { online: () => true }, sdk.factory)
    await vi.waitFor(() => expect(sdk.sockets).toHaveLength(1))
    sdk.last.open()
    await expect(p).resolves.toEqual({ result: 'ok', message: '接続できました' })
    expect(sdk.last.json).toContainEqual({ type: 'CloseStream' })
    expect(sdk.last.aborted).toBe(true)
    expect(sdk.last.args.reconnectAttempts).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
  it('auth: opaque handshake rejection while online', async () => {
    const sdk = fakeSdk()
    const p = testSttConnection(rec(), { online: () => true }, sdk.factory)
    await vi.waitFor(() => expect(sdk.sockets).toHaveLength(1))
    sdk.last.errorFail()
    const r = await p
    expect(r.result).toBe('auth')
    expect(JSON.stringify(r)).not.toContain(KEY)
  })
  it('SDK timeout path: synthetic close then TIMEOUT error → timeout (not auth)', async () => {
    const sdk = fakeSdk()
    const p = testSttConnection(rec(), { online: () => true }, sdk.factory)
    await vi.waitFor(() => expect(sdk.sockets).toHaveLength(1))
    sdk.last.errorFail(undefined, 'TIMEOUT')
    expect((await p).result).toBe('timeout')
    expect(vi.getTimerCount()).toBe(0)
  })
  it('handshake 503 (close then error with status) → service (SPEC §8), not auth or network', async () => {
    const sdk = fakeSdk()
    const p = testSttConnection(rec(), { online: () => true }, sdk.factory)
    await vi.waitFor(() => expect(sdk.sockets).toHaveLength(1))
    sdk.last.errorFail(503)
    const r = await p
    expect(r.result).toBe('service')
    expect(r.message).toBe(STT_TEST_MESSAGE.service)
  })
  it('close before open with no error event → auth after one tick', async () => {
    const sdk = fakeSdk()
    const p = testSttConnection(rec(), { online: () => true }, sdk.factory)
    await vi.waitFor(() => expect(sdk.sockets).toHaveLength(1))
    sdk.last.serverClose(1006)
    await vi.advanceTimersByTimeAsync(1)
    expect((await p).result).toBe('auth')
    expect(vi.getTimerCount()).toBe(0)
  })
  it('network: offline', async () => {
    const sdk = fakeSdk()
    const p = testSttConnection(rec(), { online: () => false }, sdk.factory)
    await vi.waitFor(() => expect(sdk.sockets).toHaveLength(1))
    sdk.last.errorFail()
    expect((await p).result).toBe('network')
  })
  it('timeout: no answer', async () => {
    const sdk = fakeSdk()
    const p = testSttConnection(rec(), { online: () => true, timeoutMs: 5000 }, sdk.factory)
    await vi.waitFor(() => expect(sdk.sockets).toHaveLength(1))
    vi.advanceTimersByTime(5000)
    expect((await p).result).toBe('timeout')
    expect(sdk.last.aborted).toBe(true)
  })
  it('config: no usable key, nothing is opened', async () => {
    const sdk = fakeSdk()
    expect((await testSttConnection(newSttRecord('deepgram', 'x'), {}, sdk.factory)).result).toBe('config')
    expect(sdk.targets).toHaveLength(0)
  })
})

describe('language (translation build, SPEC §16.1)', () => {
  it.each([false, true])(
    'uses reliable first-word capture time after leading silence only for translation (%s)',
    async (preferWordStart) => {
      const sdk = fakeSdk()
      const events: SttEvent[] = []
      const engine = createDeepgramStt(rec(), (e) => events.push(e), sdk.factory, { preferWordStart })
      await engine.start()
      sdk.last.open()
      engine.push(frame(16_000))
      const start = Date.now() - 1000
      const first = { word: 'New', start: 0.6, end: 0.8 }
      const next = { word: 'words', start: 0.8, end: 0.9 }
      const result = { final: true, start: 0, duration: 1 }
      sdk.last.results('New words', { ...result, words: [first, next] })
      sdk.last.results('New words', { ...result, words: [] })
      sdk.last.results('New words', { ...result, words: [next] })
      sdk.last.results('New words', { ...result, words: [{ ...first, start: 2 }, next] })
      sdk.last.results('New words', { ...result, words: [first, { ...next, start: 0.1 }] })
      sdk.last.results('New words', { ...result, words: [{ ...first, start: undefined }, next] })
      const finals = events.filter((e) => e.type === 'final')
      expect(finals.map((e) => e.startMs - start)).toEqual([preferWordStart ? 600 : 0, 0, 0, 0, 0, 0])
      expect(finals.map((e) => (e.translationStartMs ?? e.startMs) - start)).toEqual([600, 0, 0, 0, 0, 0])
      expect(finals.every((e) => e.endMs === start + 1000)).toBe(true)
      await engine.stop()
    },
  )

  it('accepts a word ending exactly at a fractional translation boundary but not beyond it or with mismatched formatting', async () => {
    const sdk = fakeSdk()
    const events: SttEvent[] = []
    const engine = createDeepgramStt(rec(), (e) => events.push(e), sdk.factory, { preferWordStart: true })
    await engine.start()
    sdk.last.open()
    engine.push(frame(16_000))
    const start = Date.now() - 1000
    const result = { final: true, start: 0.7, duration: 0.1 }
    const word = { word: 'five', punctuated_word: '5', start: 0.75, end: 0.8 }
    sdk.last.results('5', { ...result, words: [word] })
    sdk.last.results('5', { ...result, words: [{ ...word, end: 0.8000004 }] })
    sdk.last.results('5', { ...result, words: [{ ...word, end: 0.801 }] })
    sdk.last.results('5', { ...result, words: [{ ...word, start: 0.8001, end: 0.8002 }] })
    sdk.last.results('$5', { ...result, words: [word] })
    expect(events.filter((e) => e.type === 'final').map((e) => e.startMs - start)).toEqual([750, 750, 700, 700, 700])
    await engine.stop()
  })

  it('language_hint only with multi on nova-3 and non-empty hints', () => {
    const multi = rec({ languageMode: 'multi' })
    expect(connectArgs(multi, { languageHints: ['ja', 'en'] }).language_hint).toEqual(['ja', 'en'])
    expect(connectArgs(multi).language_hint).toBeUndefined()
    expect(connectArgs(multi, { languageHints: [] }).language_hint).toBeUndefined()
    expect(connectArgs(rec(), { languageHints: ['ja'] }).language_hint).toBeUndefined()
    expect(connectArgs({ ...multi, model: 'nova-2' }, { languageHints: ['ja'] }).language_hint).toBeUndefined()
  })

  it('baseLanguage / dominantLanguage', () => {
    expect(baseLanguage('en-US')).toBe('en')
    expect(baseLanguage('JA')).toBe('ja')
    expect(baseLanguage('')).toBeNull()
    expect(baseLanguage(3)).toBeNull()
    expect(
      dominantLanguage([
        { word: 'これは', language: 'ja' },
        { word: 'GPU', language: 'en' },
        { word: 'です', language: 'ja' },
      ]),
    ).toBe('ja')
    expect(dominantLanguage([{ word: 'x' }])).toBeNull()
  })

  it('final and partial events carry the language from words, else from alternatives.languages', async () => {
    const sdk = fakeSdk()
    const events: SttEvent[] = []
    const engine = createDeepgramStt(rec({ languageMode: 'multi' }), (e) => events.push(e), sdk.factory, {
      languageHints: ['ja', 'en'],
    })
    await engine.start()
    expect(sdk.last.args.language).toBe('multi')
    expect(sdk.last.args.language_hint).toEqual(['ja', 'en'])
    sdk.last.open()
    sdk.last.results('Hello world.', {
      final: true,
      words: [
        { word: 'hello', punctuated_word: 'Hello', start: 0, end: 0.4, language: 'en' },
        { word: 'world', punctuated_word: 'world.', start: 0.4, end: 0.8, language: 'en' },
      ],
    })
    sdk.last.message({
      type: 'Results',
      channel_index: [0],
      start: 1,
      duration: 1,
      is_final: false,
      speech_final: false,
      channel: { alternatives: [{ transcript: 'こんにちは', confidence: 0.9, words: [], languages: ['ja'] }] },
      metadata: {},
    })
    const data = events.filter((e) => e.type === 'final' || e.type === 'partial')
    expect(data[0]).toMatchObject({ type: 'final', text: 'Hello world.', language: 'en' })
    expect(data[1]).toMatchObject({ type: 'partial', language: 'ja' })
  })
})

it('leaves no recovery timer when dictation stops synchronously on reconnect', async () => {
  const sdk = fakeSdk()
  const before = vi.getTimerCount()
  const engine = createDeepgramStt(
    rec(),
    (e) => {
      if (e.type === 'status' && e.status.kind === 'reconnecting') void engine.stop()
    },
    sdk.factory,
  )
  await engine.start()
  sdk.last.open()
  expect(sdk.last.serverClose(1006)).toBe(false)
  await vi.advanceTimersByTimeAsync(0)
  expect(vi.getTimerCount()).toBe(before)
})

it('transfers a frame that failed synchronously during disconnect only once (§117)', async () => {
  const { engine, sdk } = setup()
  await engine.start()
  sdk.last.open()
  engine.push(frame(320))
  const pending = { ...frame(320, 'self', 2), translationEpoch: 5, searchEpoch: 6 }
  vi.spyOn(sdk.last, 'sendMedia').mockImplementationOnce(() => {
    sdk.last.serverClose()
    throw new Error('closed')
  })
  engine.push(pending)
  expect(engine.takeUnsent?.()).toEqual([pending])
  expect(engine.takeUnsent?.()).toEqual([])
  sdk.last.open()
  expect(sdk.last.sent).toHaveLength(1)
  await engine.stop()
})
it('allows fallback to collect the last unsubmitted queue before giving up (§117)', async () => {
  const sdk = fakeSdk()
  let count = 0
  const e = createDeepgramStt(
    rec(),
    (x) => {
      if (x.type === 'status' && x.status.kind === 'gaveUp') count = e.takeUnsent?.().length ?? 0
    },
    sdk.factory,
  )
  await e.start()
  e.push(frame(320))
  for (let i = 0; i < 5; i++) sdk.last.errorFail()
  expect(count).toBe(1)
  await e.stop()
})

it('keeps both sides of a remote sample gap distinct', async () => {
  const { engine, sdk, events } = setup()
  await engine.start()
  sdk.last.open()
  for (const at of [1000, 1080]) engine.push({ ...frame(640), at, sampleTimed: true })
  for (const start of [0, 0.04]) sdk.last.results('例', { final: true, start, duration: 0.04, words: [] })
  expect(events.filter((e) => e.type === 'final')).toMatchObject([
    { startMs: 960, endMs: 1000 },
    { startMs: 1040, endMs: 1080 },
  ])
  await engine.stop()
})
it('keeps a zero-length remote final and its endpoint together after a gap', async () => {
  const { engine, sdk, events } = setup()
  await engine.start()
  sdk.last.open()
  for (const at of [1000, 1080]) engine.push({ ...frame(640), at, sampleTimed: true })
  sdk.last.results('例', { final: true, speechFinal: true, start: 0.04, duration: 0, words: [] })
  expect(events.slice(-2)).toMatchObject([
    { type: 'final', startMs: 1040, endMs: 1040 },
    { type: 'utteranceEnd', at: 1040 },
  ])
  await engine.stop()
})
it('does not arm keepalive after synchronous stop during listening', async () => {
  const sdk = fakeSdk()
  const engine = createDeepgramStt(
    rec(),
    (e) => {
      if (e.type === 'status' && e.status.kind === 'listening') void engine.stop()
    },
    sdk.factory,
  )
  await engine.start()
  sdk.last.open()
  expect(vi.getTimerCount()).toBe(0)
})
