import { expect, it, vi } from 'vitest'
import { credentialFor, DEFAULT_SETTINGS, editRecordEndpoint, newSttRecord, validateSttRecord } from '../src/config'
import { Dictation } from '../src/dictation'
import { LLM_ORIGINS, REALTIME_URL, STT_ORIGINS } from '../src/providers'
import { sdkTarget } from '../src/stt/deepgram'
import { FallbackStt } from '../src/stt/fallback'
import { openSpeech, probeRealtime } from '../src/stt/realtime-socket'
import { createStt, testSttConnection } from '../src/stt/soniox'

const host = 'wss://api.openai.com'
const base = host + '/v1/realtime'
const record = editRecordEndpoint(newSttRecord('realtime', 'speech'), base, 'synthetic-test')
it('§137 binds the speech key to wss and reserves the query for the SDK', () => {
  expect(record.presetId).toBe('realtime')
  expect(validateSttRecord(record)).toEqual([])
  expect(credentialFor(record.endpoint)).toBe('synthetic-test')
  expect(STT_ORIGINS.has(host)).toBe(true)
  expect(LLM_ORIGINS.has(host)).toBe(false)
  expect(credentialFor(editRecordEndpoint(record, 'https://api.openai.com/v1', '').endpoint)).toBeNull()
})
it.each(['deepgram', 'soniox'])('§137 prevents %s using the new speech host', async (presetId) => {
  const bad = editRecordEndpoint(newSttRecord(presetId, 'old'), base, 'synthetic-test')
  expect(sdkTarget(bad)).toBeNull()
  expect(validateSttRecord(bad).length).toBeGreaterThan(0)
})
it.each([
  base + '/other',
  base + '?model=bad',
  'wss://api.deepgram.com/v1',
  'wss://stt-rt.soniox.com/transcribe-websocket',
  'https://api.openai.com/v1',
])('§137 rejects %s before opening a socket', async (url) => {
  const bad = editRecordEndpoint(record, url, 'synthetic-test')
  const socket = vi.fn()
  vi.stubGlobal('WebSocket', socket)
  try {
    expect(validateSttRecord(bad).length).toBeGreaterThan(0)
    expect((await testSttConnection(bad)).result).toBe('config')
    expect(socket).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }
})
it.each(['ok', 'noAck', 'mismatch', 'empty', 'auth', 'timeout', 'session', 'quota', 'lost'])(
  'probe %s',
  async (scenario) => {
    const sockets = mockSockets()
    vi.useFakeTimers()
    try {
      const record = editRecordEndpoint(newSttRecord('realtime', 's'), REALTIME_URL, 'fixture-only')
      const result = probeRealtime(record)
      const ws = sockets[0]!
      ws.dispatchEvent(new Event('open'))
      if (scenario === 'session') ws.sent[0]!.session.audio.input.format.rate = 16000
      ws.message({ ...ws.sent[0], type: 'session.updated' })
      if (scenario === 'session') expect(ws.sent.length).toBe(1)
      else {
        const pcm = ws.sent
          .filter((x) => x.audio)
          .map((x) => atob(x.audio!))
          .join('')
        expect(pcm === '\0'.repeat(24000)).toBe(true)
        expect(ws.sent.at(-1)?.type).toBe('input_audio_buffer.commit')
        if (scenario !== 'noAck') ws.message({ type: 'input_audio_buffer.committed', item_id: 'one' })
        if (scenario === 'timeout') await vi.advanceTimersByTimeAsync(12000)
        else if (scenario === 'auth' || scenario === 'quota')
          ws.message({
            type: 'error',
            error: { code: scenario === 'auth' ? 'invalid_api_key' : 'insufficient_quota', message: 'fixture-only' },
          })
        else if (scenario === 'lost') ws.close()
        else
          ws.message({
            type: 'conversation.item.input_audio_transcription.completed',
            item_id: scenario === 'mismatch' ? 'two' : 'one',
            transcript: scenario === 'empty' ? undefined : '',
          })
      }
      const r = await result
      expect(r.result).toBe(
        (
          {
            lost: 'network',
            quota: 'service',
            session: 'config',
            noAck: 'service',
            mismatch: 'service',
            empty: 'service',
          } as Record<string, string>
        )[scenario] ?? scenario,
      )
      expect(r.message).not.toContain('fixture-only')
      expect(ws.closed).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  },
)
function mockSockets() {
  const sockets: Socket[] = []
  class Socket extends EventTarget {
    sent: { type: string; audio?: string; session: { audio: { input: { format: { rate: number } } } } }[] = []
    bufferedAmount = 0
    closed = false
    constructor(url: string, protocols: string[]) {
      super()
      expect(url).toBe(base + '?intent=transcription')
      expect(protocols).toEqual(['realtime', 'openai-insecure-api-key.fixture-only'])
      sockets.push(this)
    }
    send(s: string) {
      this.sent.push(JSON.parse(s))
    }
    close() {
      this.closed = true
      this.dispatchEvent(new Event('close'))
    }
    message(data: unknown) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }))
    }
    open() {
      this.dispatchEvent(new Event('open'))
      this.message({ ...this.sent[0], type: 'session.updated' })
    }
  }
  vi.stubGlobal('WebSocket', Socket)
  return sockets
}
it('isolates closed connections', () => {
  const sockets = mockSockets()
  const record = editRecordEndpoint(newSttRecord('realtime', 's'), REALTIME_URL, 'fixture-only')
  const ready = vi.fn(),
    event = vi.fn(),
    fail = vi.fn()
  try {
    for (let i = 0; i < 10; i++) {
      const ac = new AbortController()
      const send = openSpeech(record, ac.signal, ready, event, fail)!
      const s = sockets[i]!
      s.dispatchEvent(new Event('open'))
      expect(() => send(new Int16Array(4000), true)).toThrow()
      s.message({ ...s.sent[0], type: 'session.updated' })
      expect(ready).toHaveBeenCalledTimes(i + 1)
      send(new Int16Array(12000), true)
      expect(s.sent.map((e) => e.type)).toEqual([
        'session.update',
        'input_audio_buffer.append',
        'input_audio_buffer.append',
        'input_audio_buffer.commit',
      ])
      for (const prev of sockets) prev.message({ type: 'input_audio_buffer.committed', item_id: 'id' })
      expect(event).toHaveBeenCalledTimes(i + 1)
      ac.abort()
      s.message({ type: 'error', error: { code: 'invalid_api_key' } })
      expect(() => send(new Int16Array(4000), true)).toThrow()
    }
    expect(fail).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }
})

import type { PcmFrame, SttEvent } from '../src/stt/types'
import { translationSttRecord } from '../src/translate/controller'

it.each([
  'ordered',
  'giveUpTransfer',
  'finish',
  'finishWrapper',
  'finishPrefix',
  'finishTimeout',
  'finishCancel',
  'finishLost',
  'finishEmpty',
  'pressure',
  'full',
  'cap',
  'hints',
  'vad',
  'language',
  'offline',
  'timeout',
  'auth',
  'stalled',
  'retry',
  'stop',
  'overflow',
  'invalid',
  'worker',
  'handoff',
])('§137 session %s', async (scenario) => {
  const sockets = mockSockets()
  const workers: Detector[] = []
  class Detector {
    terminated = false
    onmessage = (_e: { data: unknown }) => {}
    frames: PcmFrame[][] = []
    constructor() {
      workers.push(this)
    }
    postMessage(batch: PcmFrame[]) {
      this.frames.push(batch)
    }
    terminate() {
      this.terminated = true
    }
    data(data: unknown) {
      this.onmessage({ data })
    }
  }
  vi.stubGlobal('Worker', Detector)
  vi.useFakeTimers()
  const record = editRecordEndpoint(newSttRecord('realtime', 's'), REALTIME_URL, 'fixture-only')
  const events: SttEvent[] = []
  const e = createStt(translationSttRecord(record), (x) => events.push(x), { languageHints: ['ja', 'en'] })
  const frame = {
    speaker: 'self' as const,
    at: 1000,
    samples: new Int16Array(3200),
    translationEpoch: 4,
    searchEpoch: 8,
  }
  try {
    if (scenario.startsWith('finish')) {
      const release = vi.fn()
      const job = new Dictation(DEFAULT_SETTINGS, release, false, vi.fn())
      job.start((emit) => {
        const create = (cb: (event: SttEvent) => void) => createStt(record, cb)
        return scenario === 'finishWrapper'
          ? new FallbackStt(
              create,
              () => {
                throw Error()
              },
              emit,
            )
          : create(emit)
      })
      await vi.advanceTimersByTimeAsync(0)
      const socket = sockets[0]!
      const detector = workers[0]!
      socket.open()
      detector.data('ready')
      if (scenario === 'finishPrefix') {
        const meta = { speaker: frame.speaker, startMs: 800, endMs: 1000 }
        job.push(frame)
        detector.data({ packets: [{ meta, audio: new Int16Array(4800), through: 3200, commit: true }], retained: 0 })
        socket.message({ type: 'input_audio_buffer.committed', item_id: 'first' })
        socket.message({
          type: 'conversation.item.input_audio_transcription.completed',
          item_id: 'first',
          transcript: '会議の',
        })
        job.push(frame)
        detector.data({
          packets: [{ meta, audio: new Int16Array(2400), through: 4800, commit: false }],
          retained: 1600,
        })
        socket.message({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'tail', delta: '途中' })
        job.finish()
        detector.data({ packets: [{ meta, audio: new Int16Array(2400), through: 6400, commit: true }], retained: 0 })
        socket.message({ type: 'input_audio_buffer.committed', item_id: 'tail' })
        socket.message({
          type: 'conversation.item.input_audio_transcription.completed',
          item_id: 'tail',
          transcript: '予定',
        })
        expect(await job.result).toEqual({ text: '会議の予定' })
        return
      }
      if (scenario === 'finishLost') job.push({ ...frame, samples: new Int16Array(80001) })
      job.push(frame)
      job.finish()
      job.finish()
      job.push(frame)
      expect(release).toHaveBeenCalledTimes(1)
      expect(socket.closed).toBe(false)
      const meta = { speaker: frame.speaker, startMs: 800, endMs: 1000 }
      detector.data({ packets: [], retained: 3200 })
      expect(detector.frames).toEqual([[frame], []])
      detector.data({ packets: [{ meta, audio: new Int16Array(4800), through: 3200, commit: true }], retained: 0 })
      expect(socket.sent.at(-1)?.type).toBe('input_audio_buffer.commit')
      socket.message({ type: 'input_audio_buffer.committed', item_id: 'last' })
      socket.message({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'last', delta: '途中' })
      if (scenario === 'finishCancel') job.cancel()
      if (scenario === 'finishTimeout') await vi.advanceTimersByTimeAsync(15000)
      socket.message({
        type: 'conversation.item.input_audio_transcription.completed',
        item_id: 'last',
        transcript: scenario === 'finishEmpty' ? '' : '明日の予定',
      })
      const result = await job.result
      if (scenario === 'finish' || scenario === 'finishWrapper') expect(result).toEqual({ text: '明日の予定' })
      else expect(result).toHaveProperty('error')
      expect(release).toHaveBeenCalledTimes(1)
      expect(detector.terminated).toBe(true)
      expect(socket.closed).toBe(true)
      return
    }
    await e.start()
    const s = sockets[0]!
    const w = workers[0]!
    if (scenario === 'giveUpTransfer') {
      await e.stop()
      const transferred: PcmFrame[] = []
      const engine = createStt(record, (event) => {
        if (event.type === 'status' && event.status.kind === 'gaveUp') transferred.push(...engine.takeUnsent!())
      })
      await engine.start()
      for (let i = 1; i <= 5; i++) {
        sockets[i]!.open()
        workers[i]!.data('ready')
        if (i === 5) engine.push(frame)
        sockets[i]!.close()
        if (i < 5) await vi.advanceTimersByTimeAsync(500 * 2 ** i)
      }
      expect(transferred).toEqual([frame])
      await engine.stop()
      return
    }
    if (scenario === 'retry') {
      await vi.advanceTimersByTimeAsync(100000)
      expect(sockets.length).toBeLessThanOrEqual(5)
      expect(events.at(-1)).toMatchObject({ status: { kind: 'gaveUp' } })
      expect(workers.every((x) => x.terminated)).toBe(true)
      return
    }
    if (scenario === 'overflow') {
      for (let i = 0; i < 31; i++) e.push(frame)
      expect(e.droppedFrames).toBe(6)
      expect(e.takeUnsent?.()).toHaveLength(25)
      return
    }
    e.push(frame)
    if (['hints', 'vad', 'language'].includes(scenario)) {
      s.dispatchEvent(new Event('open'))
      const input = s.sent[0]!.session.audio.input
      if (scenario === 'vad') Reflect.deleteProperty(input, 'turn_detection')
      else
        Object.assign(
          Reflect.get(input, 'transcription'),
          scenario === 'language' ? { language: 'en' } : { languages: ['fr'] },
        )
      s.message({ ...s.sent[0], type: 'session.updated' })
      expect(events.at(-1)).toMatchObject({ status: { kind: 'error' } })
      return
    }
    s.open()
    expect(s.sent[0]).toMatchObject({ session: { audio: { input: { transcription: { languages: ['ja', 'en'] } } } } })
    expect(w.frames).toHaveLength(0)
    w.data('ready')
    expect(w.frames).toEqual([[frame]])
    if (scenario === 'worker') {
      await vi.advanceTimersByTimeAsync(5000)
      expect(w.terminated).toBe(true)
      expect(e.takeUnsent?.()).toEqual([frame])
      return
    }
    if (scenario === 'handoff') {
      expect(e.takeUnsent?.()).toEqual([frame])
      expect(e.takeUnsent?.()).toEqual([])
      expect(w.terminated).toBe(true)
      return
    }
    const meta = { speaker: frame.speaker, startMs: 800, endMs: 1000, searchEpoch: 8, translationEpoch: 4 }
    if (scenario === 'pressure') s.bufferedAmount = 320001
    w.data({
      packets: [
        { meta: { ...meta, capped: scenario === 'cap' }, audio: new Int16Array(4800), commit: true, through: 3200 },
      ],
      retained: 0,
    })
    if (scenario === 'pressure') {
      expect(e.takeUnsent?.()).toEqual([frame])
      expect(e.droppedFrames).toBe(0)
      return
    }
    expect(s.sent.at(-1)?.type).toBe('input_audio_buffer.commit')
    const delta = (id: string, delta: string) =>
      s.message({ type: 'conversation.item.input_audio_transcription.delta', item_id: id, delta })
    const complete = (id: string, transcript: string) =>
      s.message({ type: 'conversation.item.input_audio_transcription.completed', item_id: id, transcript })
    delta('a', '午前')
    expect(events).toContainEqual({ ...meta, type: 'partial', text: '午前' })
    if (scenario === 'auth') {
      s.message({ type: 'error', error: { code: 'invalid_api_key', message: 'fixture-only' } })
      expect(events.at(-1)).toMatchObject({ status: { kind: 'error' } })
      expect(JSON.stringify(events)).not.toContain('fixture-only')
      return
    }
    if (scenario === 'cap' || scenario === 'full') {
      s.message({ type: 'input_audio_buffer.committed', item_id: 'a' })
      if (scenario === 'cap') {
        complete('a', '午前')
        expect(events.at(-1)).toMatchObject({ type: 'final' })
        e.push(frame)
        w.data({ packets: [{ meta, audio: new Int16Array(4800), commit: true, through: 6400 }], retained: 0 })
        s.message({ type: 'input_audio_buffer.committed', item_id: 'tail' })
        complete('tail', '')
        expect(events.filter((e) => e.type === 'utteranceEnd')).toHaveLength(1)
        return
      }
      for (let i = 1; i <= 7; i++) {
        e.push(frame)
        w.data({ packets: [{ meta, audio: new Int16Array(4800), commit: true, through: 3200 * (i + 1) }], retained: 0 })
        s.message({ type: 'input_audio_buffer.committed', item_id: String(i) })
      }
      e.push(frame)
      expect(w.frames).toHaveLength(8)
      complete('a', '午前')
      expect(w.frames).toHaveLength(9)
      w.data({ packets: [{ meta, audio: new Int16Array(4800), commit: true, through: 28800 }], retained: 0 })
      expect(s.sent.filter((x) => x.type === 'input_audio_buffer.commit')).toHaveLength(9)
      return
    }
    if (scenario === 'invalid') s.message({ type: 'input_audio_buffer.committed', item_id: 'wrong' })
    if (scenario === 'offline') s.close()
    if (scenario === 'timeout') await vi.advanceTimersByTimeAsync(15000)
    if (scenario === 'stop') await e.stop()
    if (scenario === 'stalled' || scenario === 'ordered') {
      s.message({ type: 'input_audio_buffer.committed', item_id: 'a' })
      e.push({ ...frame, at: 1200 })
      w.data({
        packets: [
          { meta: { ...meta, startMs: 1000, endMs: 1200 }, audio: new Int16Array(4800), commit: true, through: 6400 },
        ],
        retained: 0,
      })
      s.message({ type: 'input_audio_buffer.committed', item_id: 'b' })
      complete('b', '午後')
      expect(events.filter((e) => e.type === 'final')).toHaveLength(0)
      if (scenario === 'ordered') {
        complete('a', '午前')
        expect(events.filter((e) => e.type === 'final').map((e) => e.text)).toEqual(['午前', '午後'])
        expect(events.filter((e) => e.type === 'utteranceEnd')).toHaveLength(2)
        return
      }
      await vi.advanceTimersByTimeAsync(900)
      w.data({ packets: [], retained: 0 })
      await vi.advanceTimersByTimeAsync(14100)
      expect(events.filter((e) => e.type === 'final').map((e) => e.text)).toEqual(['午後'])
      expect(e.droppedFrames).toBe(1)
    }
    expect(w.terminated).toBe(true)
    expect(s.closed).toBe(true)
    if (scenario !== 'stop') {
      expect(e.droppedFrames).toBeGreaterThan(0)
      expect(events.at(-1)).toMatchObject({ status: { kind: 'reconnecting', failedCycles: 0 } })
      await vi.advanceTimersByTimeAsync(1000)
      expect(sockets).toHaveLength(2)
    }
    const count = events.length
    complete('a', '遅着')
    expect(events).toHaveLength(count)
  } finally {
    await e.stop()
    const timers = vi.getTimerCount()
    vi.unstubAllGlobals()
    vi.useRealTimers()
    expect(timers).toBe(0)
  }
})
