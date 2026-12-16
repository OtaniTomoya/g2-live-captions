import { type Deepgram, DeepgramClient } from '@deepgram/sdk'
import { PcmQueue, SAMPLE_RATE, toLeBytes } from '../audio/input'
import { credentialFor, originOf, type SttSettings } from '../config'
import type { Speaker } from '../db'
import { isAllowedOrigin } from '../providers'
import { type BudgetState, exhausted, initialBudget, msUntilDeadline, onCycleEnd, onOpen, onResults } from './budget'
import { type PcmFrame, STT_REASON, type SttEngine, type SttEvent, type SttStatus } from './types'

/**
 * Deepgram live transcription via the official SDK (@deepgram/sdk listen.v1). The SDK owns the
 * WebSocket, URL/query building, browser auth (Sec-WebSocket-Protocol), message parsing,
 * keepalive message and reconnects. This module maps settings → connect options, SDK events →
 * SttEvent, and runs the app recovery budget (§9) through `shouldReconnect` + abort.
 *
 * Key↔host: the key comes only from credentialFor(record.endpoint), and the SDK baseUrl is
 * derived from that same canonical endpoint (same origin, which the key is bound to).
 */

type LiveSocket = Awaited<ReturnType<DeepgramClient['listen']['v1']['connect']>>
type Results = Deepgram.listen.ListenV1Results
type Word = Results['channel']['alternatives'][number]['words'][number]

/**
 * No SDK retry cap: the app budget (§9) is the only cap, enforced through `shouldReconnect` and
 * the abort signal. The SDK counter resets only after 5 s uptime, so any finite cap could run out
 * on a link whose streams each give Results but drop sooner, ending in gaveUp while they worked.
 */
const SDK_RECONNECT_ATTEMPTS = Number.POSITIVE_INFINITY
export const CONNECT_TIMEOUT_S = 10
/** Send KeepAlive when no audio was sent for this long while open (Deepgram idles out ~10 s). */
export const KEEPALIVE_MS = 4_000
/**
 * Uplink backpressure: audio the native socket may hold unsent (bytes), same 5 s budget as the
 * connecting queue (PcmQueue). Past it the uplink counts as stalled: the frame is dropped and the
 * connection is recycled (§9), so captions never fall further behind than this.
 */
export const MAX_BUFFERED_BYTES = 5 * SAMPLE_RATE * 2
/** Speaker/time timeline kept for this much audio per connection. */
const TIMELINE_KEEP_S = 300

export interface SdkTarget {
  readonly apiKey: string
  /** For DeepgramClient `baseUrl`: the endpoint without a trailing /v1 (the SDK appends /v1/listen). */
  readonly baseUrl: string
}

/** Key + SDK base URL for one STT record, or null when the key is not usable for this endpoint. */
export function sdkTarget(record: SttSettings): SdkTarget | null {
  const apiKey = credentialFor(record.endpoint)
  if (apiKey === null) return null
  const origin = originOf(record.endpoint.baseUrl)
  if (origin === null || !isAllowedOrigin(origin, 'stt')) return null
  const u = new URL(record.endpoint.baseUrl)
  u.pathname = u.pathname.replace(/\/v1\/?$/, '')
  const baseUrl = u.href.replace(/\/+$/, '')
  if (new URL(baseUrl).origin !== origin) return null
  return { apiKey, baseUrl }
}

/** Per-mode connect tweaks (SPEC §16: translation forces multi with ja/en hints). */
export interface SttTuning {
  /** `language_hint` values; sent only with language=multi on nova-3 models (SPEC §16.1). */
  readonly languageHints?: readonly string[]
  /** Translation boundaries use the first spoken word when the result includes leading silence. */
  readonly preferWordStart?: boolean
}

/** Connect options (§11 language: ja / pinned code / multi). Audio: 16 kHz s16le mono. */
export function connectArgs(record: SttSettings, tuning: SttTuning = {}) {
  const language =
    record.languageMode === 'multi' ? 'multi' : record.languageMode === 'pinned' ? record.pinnedLanguage : 'ja'
  const model = record.model.trim() || 'nova-3'
  const hints = tuning.languageHints ?? []
  return {
    model,
    language,
    ...(language === 'multi' && hints.length > 0 && model.startsWith('nova-3') ? { language_hint: [...hints] } : {}),
    encoding: 'linear16',
    sample_rate: SAMPLE_RATE,
    channels: 1,
    interim_results: 'true',
    punctuate: 'true',
    smart_format: 'true',
    endpointing: 300,
    utterance_end_ms: 1000,
    vad_events: 'false',
  } as const
}

export function createClient(t: SdkTarget): DeepgramClient {
  return new DeepgramClient({ apiKey: t.apiKey, baseUrl: t.baseUrl })
}

const CJK = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\u3000-\\u303F\\uFF00-\\uFFEF\\u30FC'
const CJK_GAP = new RegExp(`(?<=[${CJK}])\\s+(?=[${CJK}])`, 'gu')
const IS_CJK = new RegExp(`[${CJK}]`, 'u')

/** Trims and removes spaces Deepgram may put between Japanese tokens; keeps spaces in Latin text. */
export function normalizeText(s: string): string {
  return s.replace(CJK_GAP, '').replace(/\s+/g, ' ').trim()
}

function joinWords(words: readonly string[]): string {
  let out = ''
  for (const w of words) {
    if (out === '') out = w
    else out += IS_CJK.test(out.slice(-1)) && IS_CJK.test(w.slice(0, 1)) ? w : ` ${w}`
  }
  return normalizeText(out)
}

interface Run {
  readonly t0: number
  t1: number
  readonly speaker: Speaker
  readonly wall0: number
  readonly epoch: number
  readonly searchEpoch: number
}

/** Maps Deepgram stream time (s since the connection's first sample) → speaker and wall time. */
export class AudioTimeline {
  private runs: Run[] = []
  private sampleCount = 0

  add(samples: number, speaker: Speaker, at: number, epoch = 0, searchEpoch = 0): void {
    const dur = samples / SAMPLE_RATE
    const t0 = this.sampleCount / SAMPLE_RATE
    this.sampleCount += samples
    const t1 = this.sampleCount / SAMPLE_RATE
    const wall0 = at - dur * 1000
    const last = this.runs[this.runs.length - 1]
    const expectedWall = last ? last.wall0 + (t0 - last.t0) * 1000 : 0
    if (
      last &&
      last.searchEpoch === searchEpoch &&
      last.epoch === epoch &&
      last.speaker === speaker &&
      Math.abs(expectedWall - wall0) < 250
    )
      last.t1 = t1
    else this.runs.push({ t0, t1, speaker, wall0, epoch, searchEpoch })
    const keepFrom = t1 - TIMELINE_KEEP_S
    while (this.runs.length > 1 && (this.runs[0]?.t1 ?? 0) < keepFrom) this.runs.shift()
  }

  speakerOver(t0: number, t1: number): Speaker {
    const acc: Record<Speaker, number> = { self: 0, other: 0, unknown: 0 }
    let any = false
    for (const r of this.runs) {
      const o = Math.min(t1, r.t1) - Math.max(t0, r.t0)
      if (o > 0) {
        acc[r.speaker] += o
        any = true
      }
    }
    if (!any) return this.at(t0)?.speaker ?? 'unknown'
    const order: Speaker[] = ['other', 'self', 'unknown']
    return order.reduce((best, s) => (acc[s] > acc[best] ? s : best), order[0] as Speaker)
  }

  searchEpoch(t: number) {
    const run = this.at(t)
    return run && run.t0 <= t && t < run.t1 ? run.searchEpoch : -1
  }

  translationEpoch(t: number): number {
    const run = this.at(t)
    return run && run.t0 <= t && t < run.t1 ? run.epoch : -1
  }

  wallAt(t: number, fallback: number): number {
    const r = this.at(t)
    return r ? Math.round(r.wall0 + (t - r.t0) * 1000) : fallback
  }

  private at(t: number): Run | undefined {
    let best: Run | undefined
    for (const r of this.runs) {
      if (r.t0 <= t) best = r
      else break
    }
    return best ?? this.runs[0]
  }

  reset(): void {
    this.runs = []
    this.sampleCount = 0
  }
}

type EngineState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'gaveUp' | 'error' | 'stopped'

/** WS close codes that mean the server failed (RFC 6455 / IANA: internal error, restart, try later, bad gateway). */
const SERVICE_CLOSE_CODES: ReadonlySet<number> = new Set([1011, 1012, 1013, 1014])
/** Deepgram 1011 reasons caused by the client side (no audio / no frames), not by the service. */
const CLIENT_SIDE_REASON = /NET-0001|NET-0002|no_audio_timeout/i

/**
 * SPEC §5.8 `sttService`: an SDK close or error event that shows a server-side failure — handshake
 * HTTP 5xx (`statusCode`, exposed in Node only) or a WS close 1011–1014 that Deepgram did not
 * attribute to missing client audio.
 */
export function isServiceFailure(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false
  const ev = e as { statusCode?: unknown; code?: unknown; reason?: unknown }
  if (typeof ev.statusCode === 'number' && ev.statusCode >= 500 && ev.statusCode < 600) return true
  if (typeof ev.code !== 'number' || !SERVICE_CLOSE_CODES.has(ev.code)) return false
  return !(typeof ev.reason === 'string' && CLIENT_SIDE_REASON.test(ev.reason))
}

/**
 * Creates the engine. `createClientFn` exists so the connection test and tests can share code;
 * production uses the SDK client.
 */
export function createDeepgramStt(
  record: SttSettings,
  emit: (e: SttEvent) => void,
  createClientFn: (t: SdkTarget) => DeepgramClient = createClient,
  tuning: SttTuning = {},
): SttEngine {
  return new DeepgramStt(record, emit, createClientFn, tuning)
}

class DeepgramStt implements SttEngine {
  private state: EngineState = 'idle'
  private gen = 0
  private socket: LiveSocket | null = null
  private abort: AbortController | null = null
  private budget: BudgetState = initialBudget
  private deadline: ReturnType<typeof setTimeout> | null = null
  private keepalive: ReturnType<typeof setInterval> | null = null
  /** One failure reaches us twice (see onSdkClose/onSdkError); these drop the echo. */
  private skipClose = false
  private skipError = false
  private lastSentAt = 0
  private readonly queue = new PcmQueue()
  private readonly timeline = new AudioTimeline()
  private pendingUtterance = false
  /** Stream time (s) of the end of the newest pending final (its Result's start + duration). */
  private pendingEnd = 0
  /** Stream time (s) through which utterances are closed; an UtteranceEnd at or before it is stale. */
  private closedThrough = -1
  private partialShown = false
  private stallDropped = 0
  /** Why the current recovery started (SPEC §5.8 `sttService` vs network). */
  private cause: 'network' | 'service' = 'network'

  constructor(
    private readonly record: SttSettings,
    private readonly emit: (e: SttEvent) => void,
    private readonly createClientFn: (t: SdkTarget) => DeepgramClient,
    private readonly tuning: SttTuning = {},
  ) {}

  get droppedFrames(): number {
    return this.queue.dropped + this.stallDropped
  }

  async start(): Promise<void> {
    if (this.state === 'connecting' || this.state === 'open' || this.state === 'reconnecting') return
    await this.connect()
  }

  async restart(): Promise<void> {
    this.teardown()
    await this.connect()
  }

  async stop(): Promise<void> {
    this.teardown()
    this.queue.clear()
    this.state = 'stopped'
    this.status({ kind: 'idle' })
  }

  push(frame: PcmFrame): void {
    if (this.state === 'open' && this.socket?.readyState === 1) {
      if (bufferedBytes(this.socket) > MAX_BUFFERED_BYTES) {
        this.stallDropped++
        this.recycleStalled(this.socket)
        return
      }
      this.flushQueue()
      this.send(frame)
      return
    }
    if (this.state === 'connecting' || this.state === 'reconnecting' || this.state === 'open') this.queue.push(frame)
  }

  private async connect(): Promise<void> {
    const target = sdkTarget(this.record)
    if (target === null) {
      const reason = credentialFor(this.record.endpoint) === null ? STT_REASON.keyNeeded : STT_REASON.badEndpoint
      this.state = 'error'
      this.status({ kind: 'error', reason })
      return
    }
    const g = ++this.gen
    const abort = new AbortController()
    this.abort = abort
    this.budget = initialBudget
    this.state = 'connecting'
    this.status({ kind: 'connecting' })
    let socket: LiveSocket
    try {
      socket = await this.createClientFn(target).listen.v1.connect({
        ...connectArgs(this.record, this.tuning),
        reconnectAttempts: SDK_RECONNECT_ATTEMPTS,
        connectionTimeoutInSeconds: CONNECT_TIMEOUT_S,
        abortSignal: abort.signal,
        shouldReconnect: (e: unknown) => this.onShouldReconnect(g, e),
      })
    } catch {
      if (g !== this.gen) return
      this.state = 'error'
      this.abort = null
      this.status({ kind: 'error', reason: STT_REASON.failed })
      return
    }
    if (g !== this.gen) {
      safeClose(socket)
      return
    }
    this.socket = socket
    socket.on('open', () => g === this.gen && this.onOpen())
    socket.on('message', (m) => g === this.gen && this.onMessage(m))
    socket.on('close', (e: unknown) => this.onSdkClose(g, e))
    socket.on('error', (e: unknown) => this.onSdkError(g, e))
    try {
      socket.connect()
    } catch {
      this.onSdkError(g)
    }
  }

  private onOpen(): void {
    this.budget = onOpen(this.budget, Date.now())
    this.clearDeadline()
    this.state = 'open'
    this.timeline.reset()
    this.pendingEnd = 0
    this.closedThrough = -1
    this.lastSentAt = Date.now()
    this.status({ kind: 'listening' })
    this.flushQueue()
    this.stopKeepalive()
    this.keepalive = setInterval(() => {
      if (this.state !== 'open' || Date.now() - this.lastSentAt < KEEPALIVE_MS) return
      try {
        this.socket?.sendKeepAlive({ type: 'KeepAlive' })
        this.lastSentAt = Date.now()
      } catch {
        // Not open any more; the close event drives recovery.
      }
    }, KEEPALIVE_MS / 2)
  }

  /**
   * SDK (core/websocket/ws.mjs) delivery of one failure:
   *  - server/network close: shouldReconnect(event), then the `close` event;
   *  - handshake error/timeout: a synthetic `close`, then `error` (shouldReconnect not consulted);
   *  - failed URL/socket creation: `error` only.
   * Each failure is counted once; the echo is skipped (flags also expire after the current run).
   */
  private onShouldReconnect(g: number, e?: unknown): boolean {
    if (g !== this.gen) return false
    const gaveUp = this.endCycle(g, isServiceFailure(e))
    this.skipClose = true
    queueMicrotask(() => {
      this.skipClose = false
    })
    return !gaveUp
  }

  private onSdkClose(g: number, e?: unknown): void {
    if (g !== this.gen) return
    if (this.skipClose) {
      this.skipClose = false
      return
    }
    this.endCycle(g, isServiceFailure(e))
    this.skipError = true
    queueMicrotask(() => {
      this.skipError = false
    })
  }

  private onSdkError(g: number, e?: unknown): void {
    if (g !== this.gen) return
    if (this.skipError) {
      this.skipError = false
      // Handshake 5xx: the synthetic close already counted this cycle; only its cause is relabelled.
      if (this.state === 'reconnecting' && isServiceFailure(e) && this.cause !== 'service') {
        this.cause = 'service'
        this.status({ kind: 'reconnecting', failedCycles: this.budget.failedCycles, cause: 'service' })
      }
      return
    }
    this.endCycle(g, isServiceFailure(e))
  }

  /** Records the end of the current cycle. Returns true when the engine gave up (or is not running). */
  private endCycle(g: number, service = false): boolean {
    if (g !== this.gen) return true
    if (this.state === 'gaveUp' || this.state === 'stopped' || this.state === 'error') return true
    this.stopKeepalive()
    if (this.partialShown) this.clearPartial()
    const now = Date.now()
    this.budget = onCycleEnd(this.budget, now)
    if (exhausted(this.budget, now)) {
      this.giveUp()
      return true
    }
    this.state = 'reconnecting'
    this.cause = service ? 'service' : 'network'
    this.status({ kind: 'reconnecting', failedCycles: this.budget.failedCycles, cause: this.cause })
    this.armDeadline(g)
    return false
  }

  private armDeadline(g: number): void {
    this.clearDeadline()
    const ms = msUntilDeadline(this.budget, Date.now())
    if (ms === null) return
    this.deadline = setTimeout(() => {
      this.deadline = null
      if (g !== this.gen || this.state === 'open') return
      if (exhausted(this.budget, Date.now())) this.giveUp()
      else this.armDeadline(g)
    }, ms)
  }

  private giveUp(): void {
    this.teardown()
    this.queue.clear()
    this.state = 'gaveUp'
    this.status({ kind: 'gaveUp', reason: STT_REASON.gaveUp })
  }

  /** Stops the current connection and all timers; later SDK events are ignored (gen bump). */
  private teardown(): void {
    this.gen++
    this.clearDeadline()
    this.stopKeepalive()
    this.abort?.abort()
    this.abort = null
    if (this.socket) safeClose(this.socket)
    this.socket = null
    this.budget = initialBudget
    this.skipClose = false
    this.skipError = false
    this.pendingUtterance = false
    this.pendingEnd = 0
    this.closedThrough = -1
    if (this.partialShown) this.clearPartial()
  }

  private onMessage(m: unknown): void {
    if (!m || typeof m !== 'object') return
    const msg = m as { type?: unknown }
    if (msg.type === 'Results') this.onResults(m as Results)
    else if (msg.type === 'UtteranceEnd') {
      const last = (m as { last_word_end?: unknown }).last_word_end
      // -1 = already finalized (Deepgram: ignore); at/before closedThrough = an utterance already closed.
      if (typeof last === 'number' && (last < 0 || last <= this.closedThrough)) return
      this.endUtterance(typeof last === 'number' ? last : null)
    }
  }

  private onResults(r: Results): void {
    this.budget = onResults(this.budget)
    this.clearDeadline()
    const alt = r.channel?.alternatives?.[0]
    const text = normalizeText(alt?.transcript ?? '')
    const isFinal = r.is_final === true
    this.emit({ type: 'results', isFinal, hasSpeech: text !== '' })
    const t0 = typeof r.start === 'number' ? r.start : 0
    const t1 = t0 + (typeof r.duration === 'number' ? r.duration : 0)
    const now = Date.now()
    const words = alt?.words ?? []
    const altLang = baseLanguage(alt?.languages?.[0])
    if (!isFinal) {
      if (text === '') return
      this.partialShown = true
      const language = dominantLanguage(words) ?? altLang
      const parts = this.splitBySpeaker(text, words, t0, t1)
      const speechStart = parts.length === 1 && parts[0]?.text === text ? parts[0].speechStart : t0
      this.emit({
        type: 'partial',
        searchEpoch: this.timeline.searchEpoch(speechStart),
        translationStartMs: this.timeline.wallAt(speechStart, now),
        text,
        speaker: this.timeline.speakerOver(t0, t1),
        startMs: this.timeline.wallAt(t0, now),
        endMs: this.timeline.wallAt(t1, now),
        ...(language ? { language } : {}),
      })
      return
    }
    if (text === '') {
      if (this.partialShown) this.clearPartial()
    } else {
      this.partialShown = false
      for (const part of this.splitBySpeaker(text, words, t0, t1)) {
        const language = dominantLanguage(part.words) ?? altLang
        this.emit({
          type: 'final',
          text: part.text,
          speaker: part.speaker,
          searchEpoch: this.timeline.searchEpoch(part.speechStart),
          translationEpoch: this.timeline.translationEpoch(part.speechStart),
          translationStartMs: this.timeline.wallAt(part.speechStart, now),
          startMs: this.timeline.wallAt(part.t0, now),
          endMs: this.timeline.wallAt(part.t1, now),
          ...(language ? { language } : {}),
        })
      }
      this.pendingUtterance = true
      this.pendingEnd = t1
    }
    if (r.speech_final === true) this.endUtterance(t1)
  }

  private splitBySpeaker(text: string, words: readonly Word[], t0: number, t1: number) {
    const groups: { speaker: Speaker; words: string[]; raw: Word[]; t0: number; t1: number }[] = []
    for (const w of words) {
      if (typeof w?.start !== 'number' || typeof w.end !== 'number') continue
      const sp = this.timeline.speakerOver(w.start, Math.max(w.end, w.start + 0.001))
      const token = (w.punctuated_word ?? w.word ?? '').trim()
      if (token === '') continue
      const last = groups[groups.length - 1]
      if (last && last.speaker === sp) {
        last.words.push(token)
        last.raw.push(w)
        last.t1 = w.end
      } else groups.push({ speaker: sp, words: [token], raw: [w], t0: w.start, t1: w.end })
    }
    if (groups.length <= 1) {
      const group = groups[0]
      // The result end is start + duration, so allow half a millisecond of rounding at word ends.
      const latestEnd = t1 + 0.0005
      const useWords =
        group &&
        group.t0 > t0 &&
        group.raw.length === words.length &&
        words.every((w) => w.start >= group.t0 && w.start < t1 && w.end > w.start && w.end <= latestEnd) &&
        joinWords(group.words) === text
      const speechStart = useWords ? group.t0 : t0
      return [
        {
          text,
          speaker: group?.speaker ?? this.timeline.speakerOver(t0, t1),
          words,
          speechStart,
          t0: this.tuning.preferWordStart ? speechStart : t0,
          t1,
        },
      ]
    }
    return groups
      .map((gr) => ({
        text: joinWords(gr.words),
        speaker: gr.speaker,
        words: gr.raw,
        speechStart: gr.t0,
        t0: gr.t0,
        t1: gr.t1,
      }))
      .filter((p) => p.text !== '')
  }

  private endUtterance(streamTime: number | null): void {
    if (!this.pendingUtterance) return
    this.pendingUtterance = false
    this.closedThrough = this.pendingEnd
    const now = Date.now()
    this.emit({ type: 'utteranceEnd', at: streamTime === null ? now : this.timeline.wallAt(streamTime, now) })
  }

  private clearPartial(): void {
    this.partialShown = false
    const now = Date.now()
    this.emit({ type: 'partial', text: '', speaker: 'unknown', startMs: now, endMs: now })
  }

  /**
   * Stalled uplink: drop what the socket holds and reconnect through the SDK. Its synthetic
   * close runs onSdkClose → endCycle (counted by the §9 budget, status `reconnecting`); frames
   * then wait in the bounded queue until the next open.
   */
  private recycleStalled(socket: LiveSocket): void {
    try {
      socket.socket.reconnect()
    } catch {
      // Fall through: the state check below forces the cycle end.
    }
    if (this.state === 'open' && this.socket === socket) this.endCycle(this.gen)
  }

  private flushQueue(): void {
    if (this.queue.length === 0) return
    for (const f of this.queue.drain()) this.send(f)
  }

  private send(f: PcmFrame): void {
    try {
      this.socket?.sendMedia(toLeBytes(f.samples))
      this.timeline.add(f.samples.length, f.speaker, f.at, f.translationEpoch, f.searchEpoch)
      this.lastSentAt = Date.now()
    } catch {
      // Socket left OPEN between the check and the send; keep the frame for the next connection.
      this.queue.push(f)
    }
  }

  private stopKeepalive(): void {
    if (this.keepalive !== null) clearInterval(this.keepalive)
    this.keepalive = null
  }

  private clearDeadline(): void {
    if (this.deadline !== null) clearTimeout(this.deadline)
    this.deadline = null
  }

  private status(s: SttStatus): void {
    this.emit({ type: 'status', status: s })
  }
}

/** Lower-case base language of a BCP-47 tag ('ja-JP' → 'ja'), or null. */
export function baseLanguage(tag: unknown): string | null {
  if (typeof tag !== 'string') return null
  const base = tag.trim().toLowerCase().split(/[-_]/)[0] ?? ''
  return /^[a-z]{2,3}$/.test(base) ? base : null
}

/** Language with the most characters among the words that carry one (multi only), or null. */
export function dominantLanguage(
  words: readonly { word?: string | undefined; punctuated_word?: string | undefined; language?: string | undefined }[],
): string | null {
  const acc = new Map<string, number>()
  for (const w of words) {
    const lang = baseLanguage(w?.language)
    if (lang === null) continue
    const n = Array.from((w.punctuated_word ?? w.word ?? '').trim()).length || 1
    acc.set(lang, (acc.get(lang) ?? 0) + n)
  }
  let best: string | null = null
  let bestN = 0
  for (const [lang, n] of acc) {
    if (n > bestN) {
      best = lang
      bestN = n
    }
  }
  return best
}

/** Bytes queued on the SDK socket and its native WebSocket but not yet transmitted. */
function bufferedBytes(socket: LiveSocket): number {
  const n = socket.socket?.bufferedAmount
  return typeof n === 'number' && Number.isFinite(n) ? n : 0
}

function safeClose(socket: LiveSocket): void {
  try {
    socket.close()
  } catch {
    // Already closed.
  }
}

/** §8 test connection: open + close one stream. Never reports a key, URL or raw error. */
export type SttTestResult =
  | { readonly result: 'ok'; readonly message: string }
  | { readonly result: 'auth' | 'network' | 'service' | 'timeout' | 'config'; readonly message: string }

export const STT_TEST_MESSAGE = {
  ok: '接続できました',
  config: 'キーまたは接続先が未設定です',
  auth: '接続を拒否されました。APIキーと接続先を確認してください',
  network: 'ネットワークに接続できません。通信状態を確認してください',
  service: '音声認識サービスで障害が起きています。時間をおいて再試行してください',
  timeout: '応答がありません。時間をおいて再試行してください',
} as const

export async function testSttConnection(
  record: SttSettings,
  opts: { timeoutMs?: number; online?: () => boolean } = {},
  createClientFn: (t: SdkTarget) => DeepgramClient = createClient,
): Promise<SttTestResult> {
  const target = sdkTarget(record)
  if (target === null) return { result: 'config', message: STT_TEST_MESSAGE.config }
  const timeoutMs = opts.timeoutMs ?? (CONNECT_TIMEOUT_S + 2) * 1000
  const online = opts.online ?? (() => (typeof navigator === 'undefined' ? true : navigator.onLine !== false))
  const abort = new AbortController()
  let socket: LiveSocket | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let closeTimer: ReturnType<typeof setTimeout> | null = null
  let settled = false
  const fail = (kind: 'auth' | 'network' | 'service' | 'timeout'): SttTestResult => ({
    result: kind,
    message: STT_TEST_MESSAGE[kind],
  })
  try {
    return await new Promise<SttTestResult>((resolvePromise) => {
      const resolve = (r: SttTestResult) => {
        if (settled) return
        settled = true
        resolvePromise(r)
      }
      timer = setTimeout(() => resolve(fail('timeout')), timeoutMs)
      createClientFn(target)
        .listen.v1.connect({
          ...connectArgs(record),
          reconnectAttempts: 0,
          connectionTimeoutInSeconds: CONNECT_TIMEOUT_S,
          abortSignal: abort.signal,
          shouldReconnect: () => false,
        })
        .then((s) => {
          if (abort.signal.aborted) {
            safeClose(s)
            return
          }
          socket = s
          s.on('open', () => {
            try {
              s.sendCloseStream({ type: 'CloseStream' })
            } catch {
              // Closing anyway below.
            }
            resolve({ result: 'ok', message: STT_TEST_MESSAGE.ok })
          })
          s.on('error', (e) => resolve(classify(e, online())))
          // The SDK's error path (handshake failure, TIMEOUT) emits a synthetic close right before
          // the error, so a close decides only after a turn of the event loop: the error, if any,
          // classifies the failure first.
          s.on('close', () => {
            if (settled || closeTimer !== null) return
            closeTimer = setTimeout(() => resolve(classifyClose(online())), 0)
          })
          s.connect()
        })
        .catch(() => resolve(online() ? fail('auth') : fail('network')))
    })
  } finally {
    if (timer !== null) clearTimeout(timer)
    if (closeTimer !== null) clearTimeout(closeTimer)
    abort.abort()
    if (socket) safeClose(socket)
  }

  function classify(e: { message?: string; statusCode?: number | undefined } | undefined, isOnline: boolean) {
    if (!isOnline) return fail('network')
    if (e?.message === 'TIMEOUT') return fail('timeout')
    const sc = e?.statusCode
    if (sc === 401 || sc === 403) return fail('auth')
    if (typeof sc === 'number' && sc >= 500) return fail('service')
    // Browsers hide the handshake status: an online, opaque rejection is almost always key/host.
    return fail('auth')
  }
  /** Closed before open. Browsers report an opaque 1006 for a rejected handshake (bad key/host). */
  function classifyClose(isOnline: boolean) {
    return isOnline ? fail('auth') : fail('network')
  }
}
