import {
  AuthError,
  BadRequestError,
  ConnectionError,
  QuotaError,
  type RealtimeResult,
  RealtimeSttSession,
  SonioxError,
} from '@soniox/client'
import { PcmQueue, SAMPLE_RATE, toLeBytes } from '../audio/input'
import { credentialFor, type SttRecord, validateSttRecord } from '../config'
import { SONIOX_URL } from '../providers'
import { exhausted, initialBudget, msUntilDeadline, onCycleEnd, onOpen, onResults } from './budget'
import {
  createDeepgramStt,
  STT_TEST_MESSAGE,
  type SttTestResult,
  type SttTuning,
  testSttConnection as testDeepgram,
} from './deepgram'
import { BatchStt, probeBatch } from './gemini'
import { RealtimeStt } from './realtime'
import { probeRealtime } from './realtime-socket'
import { AudioTimeline, baseLanguage, normalizeText } from './timeline'
import { type PcmFrame, STT_REASON, type SttEngine, type SttEvent, type SttStatus, type SttText } from './types'

function denied(e: unknown) {
  return e instanceof AuthError || (e instanceof SonioxError && e.statusCode === 403)
}
function terminalOnly(result: RealtimeResult) {
  return result.finished && !result.tokens.length
}
function session(r: SttRecord, signal: AbortSignal, tuning: SttTuning = {}) {
  if (r.presetId !== 'soniox' || validateSttRecord(r).length) return
  const key = credentialFor(r.endpoint)
  if (!key) return
  const multi = r.languageMode === 'multi'
  const hints =
    tuning.languageHints ?? (multi ? r.spokenLanguages : [r.languageMode === 'ja' ? 'ja' : r.pinnedLanguage])
  return new RealtimeSttSession(
    key,
    SONIOX_URL,
    {
      model: r.model.trim(),
      audio_format: 'pcm_s16le',
      sample_rate: SAMPLE_RATE,
      num_channels: 1,
      enable_language_identification: multi,
      enable_endpoint_detection: true,
      ...(hints?.length
        ? {
            language_hints: [...new Set(hints)],
            language_hints_strict: !tuning.languageHints && (!multi || !!r.restrictLanguages),
          }
        : {}),
    },
    { signal, connect_timeout_ms: 10000, auth_transport: 'protocol-list' },
  )
}

type Emit = (event: SttEvent) => void
export function createStt(r: SttRecord, emit: Emit, tuning: SttTuning = {}): SttEngine {
  if (r.presetId === 'gemini-speech' || r.presetId === 'hosted') return new BatchStt(r, emit, tuning)
  if (r.presetId === 'realtime') return new RealtimeStt(r, emit, tuning)
  return r.presetId === 'soniox' ? new Soniox(r, emit, tuning) : createDeepgramStt(r, emit, undefined, tuning)
}

// The SDK strips endpoint markers and reports the remaining tokens in transcript order.
function compatible(a: SttText, b: SttText) {
  return (
    a.speaker === b.speaker &&
    a.language === b.language &&
    a.translationEpoch === b.translationEpoch &&
    a.searchEpoch === b.searchEpoch
  )
}
function combine(a: SttText, b: SttText): SttText {
  return { ...a, text: a.text + b.text, endMs: b.endMs }
}
class Tokens {
  private partial = false
  private stable: SttText | undefined
  private provisional: SttText | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private lastFinal: number | undefined
  readonly timeline = new AudioTimeline()
  constructor(
    private emit: Emit,
    private multi: boolean,
  ) {}
  result(result: RealtimeResult, sent: number) {
    const finals: SttText[] = []
    let partial: SttText | undefined
    for (const token of result.tokens) {
      if (!token.text) continue
      const { start_ms: start, end_ms: end } = token
      const timed =
        start !== undefined &&
        end !== undefined &&
        Number.isFinite(start) &&
        Number.isFinite(end) &&
        start >= 0 &&
        end >= start &&
        end * SAMPLE_RATE <= sent * 1000
      const from = timed ? start / 1000 : -1
      const to = timed ? end / 1000 : -1
      const t = this.timeline
      const language = this.multi ? baseLanguage(token.language) : undefined
      const now = Date.now()
      const part: SttText = {
        text: token.text,
        speaker: timed ? t.speakerOver(from, to) : 'unknown',
        startMs: timed ? t.wallAt(from, now) : now,
        endMs: timed ? t.wallEnd(to, now, from) : now,
        translationEpoch: t.translationEpoch(from),
        searchEpoch: t.searchEpoch(from),
        ...(language ? { language } : {}),
      }
      const prev = token.is_final ? finals.at(-1) : partial
      if (!token.is_final) partial = prev && compatible(prev, part) ? combine(prev, part) : part
      else if (prev && compatible(prev, part)) finals[finals.length - 1] = combine(prev, part)
      else finals.push(part)
    }
    this.emit({ type: 'results', isFinal: finals.length > 0, hasSpeech: result.tokens.some((t) => !!t.text.trim()) })
    this.provisional = partial
    for (const f of finals) {
      if (this.stable && !compatible(this.stable, f)) this.flush()
      this.stable = this.stable ? combine(this.stable, f) : f
      if (
        f.searchEpoch === -1 ||
        f.translationEpoch === -1 ||
        this.stable.text.length >= 160 ||
        /[。！？!?]\s*$/u.test(this.stable.text)
      )
        this.flush()
      else {
        clearTimeout(this.timer)
        this.timer = setTimeout(() => {
          this.flush()
          this.preview()
        }, 1000)
      }
    }
    if (this.stable && partial && !compatible(this.stable, partial)) this.flush()
    this.preview()
  }
  private preview() {
    const p =
      this.stable && this.provisional ? combine(this.stable, this.provisional) : (this.stable ?? this.provisional)
    if (!p) return this.clear()
    const text = normalizeText(p.text)
    this.partial = !!text
    this.emit({ ...p, text, type: 'partial' })
  }
  takeFinal() {
    clearTimeout(this.timer)
    this.timer = undefined
    const f = this.stable
    this.stable = undefined
    const text = f && normalizeText(f.text)
    return f && text ? { ...f, text } : undefined
  }
  flush() {
    const f = this.takeFinal()
    if (!f) return
    this.lastFinal = f.endMs
    this.partial = false
    this.emit({ ...f, type: 'final' })
  }
  clear() {
    if (!this.partial) return
    this.partial = false
    const at = Date.now()
    this.emit({
      type: 'partial',
      text: '',
      speaker: 'unknown',
      startMs: at,
      endMs: at,
      searchEpoch: -1,
      translationEpoch: -1,
    })
  }
  end() {
    this.flush()
    if (this.lastFinal === undefined) return
    const at = this.lastFinal
    this.lastFinal = undefined
    this.emit({ type: 'utteranceEnd', at })
    if (this.provisional) this.preview()
  }
}

const maximum = 5 * SAMPLE_RATE
class Soniox implements SttEngine {
  private cycle: AbortController | undefined
  private retry: ReturnType<typeof setTimeout> | undefined
  private stalled: ReturnType<typeof setTimeout> | undefined
  private send: ((frames: PcmFrame[]) => void) | undefined
  private queue = new PcmQueue()
  private budget = initialBudget
  private running = false
  private tokens: Tokens | undefined
  constructor(
    private record: SttRecord,
    private emit: Emit,
    private tuning: SttTuning,
  ) {}
  takeFinal() {
    return this.tokens?.takeFinal()
  }
  takeUnsent() {
    return this.queue.drain()
  }
  get droppedFrames() {
    return this.queue.dropped
  }
  private status(status: SttStatus) {
    this.emit({ type: 'status', status })
  }
  async start() {
    if (this.running) return
    this.running = true
    this.budget = initialBudget
    this.status({ kind: 'connecting' })
    this.open()
  }
  async restart() {
    this.shutdown()
    await this.start()
  }
  async stop() {
    this.shutdown()
    this.status({ kind: 'idle' })
  }
  private disconnect() {
    const cycle = this.cycle
    this.cycle = undefined
    clearTimeout(this.retry)
    clearTimeout(this.stalled)
    this.stalled = undefined
    this.send = undefined
    cycle?.abort()
    this.tokens?.takeFinal()
    this.tokens?.clear()
    this.tokens = undefined
  }
  private shutdown() {
    this.running = false
    this.disconnect()
    this.queue.clear()
  }
  push(frame: PcmFrame) {
    if (!this.running || !frame.samples.length) return
    this.queue.push(frame)
    this.drain()
  }
  private drain() {
    if (this.send && this.queue.length) this.send(this.queue.drain())
  }
  private giveUp() {
    this.running = false
    this.disconnect()
    this.status({ kind: 'gaveUp', reason: STT_REASON.gaveUp })
    this.queue.clear()
  }
  private open() {
    if (!this.running) return
    if (exhausted(this.budget, performance.now())) return this.giveUp()
    const cycle = new AbortController()
    this.cycle = cycle
    const current = () => this.cycle === cycle
    const unprocessed: number[] = []
    const fail = (e?: unknown) => {
      if (!current()) return
      this.tokens?.flush()
      this.queue.dropped += unprocessed.length
      if (denied(e) || e instanceof BadRequestError || e instanceof QuotaError) {
        this.shutdown()
        this.status({
          kind: 'error',
          reason: denied(e)
            ? STT_REASON.keyNeeded
            : e instanceof BadRequestError
              ? STT_REASON.badEndpoint
              : STT_REASON.quota,
        })
        return
      }
      this.disconnect()
      this.budget = onCycleEnd(this.budget, performance.now())
      if (exhausted(this.budget, performance.now())) return this.giveUp()
      const { failedCycles } = this.budget
      this.retry = setTimeout(
        () => this.open(),
        Math.min(500 * 2 ** failedCycles, msUntilDeadline(this.budget, performance.now()) ?? 60000),
      )
      this.status({
        kind: 'reconnecting',
        failedCycles,
        cause: e instanceof SonioxError && (e.statusCode ?? 0) >= 500 ? 'service' : 'network',
      })
    }
    const sdk = session(this.record, cycle.signal, this.tuning)
    if (!sdk) {
      this.shutdown()
      this.status({
        kind: 'error',
        reason: credentialFor(this.record.endpoint) ? STT_REASON.badEndpoint : STT_REASON.keyNeeded,
      })
      return
    }
    const deadline = msUntilDeadline(this.budget, performance.now())
    if (deadline !== null)
      this.retry = setTimeout(() => {
        if (current()) this.giveUp()
      }, deadline)
    const tokens = new Tokens(this.emit, this.record.languageMode === 'multi')
    this.tokens = tokens
    let sent = 0
    let processed = 0
    sdk.on('error', fail)
    sdk.on('finished', () => fail())
    sdk.on('endpoint', () => {
      if (current()) tokens.end()
    })
    sdk.on('result', (result) => {
      if (!current()) return
      const ack = Math.floor((result.total_audio_proc_ms * SAMPLE_RATE) / 1000)
      if (Number.isFinite(ack) && ack > processed && ack < sent + SAMPLE_RATE / 1000) {
        processed = Math.min(ack, sent)
        while (unprocessed.length && unprocessed[0]! <= ack) unprocessed.shift()
        clearTimeout(this.stalled)
        this.stalled = undefined
      }
      if (terminalOnly(result)) return
      this.budget = onResults(this.budget)
      tokens.result(result, sent)
      if (current() && !result.finished) this.drain()
    })
    void sdk.connect().then(() => {
      if (!current()) return
      clearTimeout(this.retry)
      this.budget = onOpen(this.budget, performance.now())
      // SDK auto-keepalive only runs while paused. A live bridge can also fall silent.
      let lastAudio = performance.now()
      const heartbeat = setInterval(() => {
        if (current() && performance.now() - lastAudio >= 4000) sdk.keepAlive()
      }, 4000)
      cycle.signal.addEventListener('abort', () => clearInterval(heartbeat), { once: true })
      this.send = (frames) => {
        for (const [index, frame] of frames.entries()) {
          const count = frame.samples.length
          if (sent - processed + count > maximum) {
            for (const pending of frames.slice(index)) this.queue.push(pending)
            this.stalled ??= setTimeout(fail, 5000)
            break
          }
          try {
            sdk.sendAudio(toLeBytes(frame.samples))
          } catch (e) {
            this.queue.dropped++
            for (const pending of frames.slice(index + 1)) this.queue.push(pending)
            fail(e)
            return
          }
          lastAudio = performance.now()
          sent += count
          unprocessed.push(sent)
          tokens.timeline.add(
            count,
            frame.speaker,
            frame.at,
            frame.translationEpoch,
            frame.searchEpoch,
            frame.sampleTimed,
          )
        }
      }
      this.status({ kind: 'listening' })
      this.drain()
    }, fail)
  }
}

export async function testSttConnection(
  r: SttRecord,
  opts: Pick<SttTuning, 'reserveSpeech' | 'unsafeSpeech'> & {
    signal?: AbortSignal
    timeoutMs?: number
    online?: () => boolean
  } = {},
): Promise<SttTestResult> {
  if (r.presetId === 'gemini-speech' || r.presetId === 'hosted')
    return probeBatch(r, opts.reserveSpeech, opts.timeoutMs, opts.signal, opts.unsafeSpeech)
  if (r.presetId === 'realtime') return probeRealtime(r, opts.timeoutMs)
  if (r.presetId !== 'soniox') return testDeepgram(r, opts)
  const ctrl = new AbortController()
  const result = (kind: SttTestResult['result']): SttTestResult => ({ result: kind, message: STT_TEST_MESSAGE[kind] })
  const sdk = session(r, ctrl.signal)
  if (!sdk) return result('config')
  try {
    return await new Promise<SttTestResult>((resolve) => {
      const timer = setTimeout(() => finish('timeout'), opts.timeoutMs ?? 12000)
      function finish(kind: SttTestResult['result']) {
        clearTimeout(timer)
        resolve(result(kind))
      }
      let opened = false
      const fail = (e: unknown) => {
        if (!opened && e instanceof ConnectionError && (opts.online?.() ?? globalThis.navigator?.onLine)) {
          clearTimeout(timer)
          resolve({ result: 'network', message: '接続できません。APIキーと通信状態を確認してください' })
          return
        }
        if (e instanceof BadRequestError) {
          clearTimeout(timer)
          resolve({ result: 'config', message: '音声認識のモデルと言語の設定を確認してください' })
          return
        }
        if (e instanceof QuotaError) {
          clearTimeout(timer)
          resolve({ result: 'service', message: '音声認識の利用枠と同時接続数を確認してください' })
          return
        }
        finish(denied(e) ? 'auth' : e instanceof SonioxError && (e.statusCode ?? 0) >= 500 ? 'service' : 'network')
      }
      sdk.on('result', (r) => {
        const confirmed = opened && r.total_audio_proc_ms > 0 && r.total_audio_proc_ms <= 500
        finish(terminalOnly(r) && !confirmed ? 'network' : 'ok')
      })
      sdk.on('error', fail)
      void sdk
        .connect()
        .then(() => {
          if (ctrl.signal.aborted) return
          opened = true
          sdk.sendAudio(new Uint8Array(SAMPLE_RATE))
          return sdk.finish()
        })
        .catch(fail)
    })
  } finally {
    ctrl.abort()
  }
}
