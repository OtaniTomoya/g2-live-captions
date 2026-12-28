import { credentialFor, type LlmRecord } from '../config'
import type { Receipt } from '../db'
import { type LlmCall, LlmError, type LlmFailure, type LlmTransport } from '../llm/client'
import { STATUS_TEXT, type Status } from '../status'
import { CONTEXT_UNITS, translationSystem, translationUser } from './prompt'
import { type Direction, joinText, UNIT_CAP, type Unit, weight } from './units'

/**
 * Translation requests (SPEC §16.1): one streamed LLM request per unit, ≤ MAX_IN_FLIGHT at a
 * time, queued units of the same direction merged when a slot frees, daily cap checked per
 * request, no unit replay (the transport handles the §8 effort fallback). Pairs live in memory only.
 */

export type PairState = 'queued' | 'streaming' | 'done' | 'failed' | 'cancelled'

export interface Pair {
  readonly tabSession?: number
  readonly id: number
  readonly direction: Direction
  readonly source: string
  /** Translation so far (streaming) or final. */
  readonly translation: string
  readonly state: PairState
  /** Short ja text shown instead of a translation (failed). */
  readonly note: string
  readonly at: number
}

export const MAX_IN_FLIGHT = 2
export const MAX_PAIRS = 200
/**
 * Most units waiting for a slot (SPEC §16.1 overload). A new unit past this drops the oldest
 * waiting one (cancelled, note `skipped`), so memory and lag stay bounded under sustained overload.
 */
export const MAX_QUEUED = 6
/** The `llmBehind` warning outlives a success until this long after the last skip. */
export const SKIP_WARN_MS = 10_000
/** Consecutive failures before the status turns to error severity (SPEC §6 rule reused). */
export const FAILS_FOR_ERROR = 3
const RATE_LIMIT_MS = 30_000
type Rejection = 'auth' | 'rateLimit' | 'quota'

export const PAIR_NOTE = {
  failed: '翻訳できませんでした',
  cap: '上限のため翻訳しません',
  usage: '利用回数を記録できません',
  skipped: '追いつかないため省略',
  auth: '認証エラーで翻訳を省略',
  rateLimit: '利用制限のため翻訳を省略',
  quota: '利用枠のため翻訳を省略',
  changed: '翻訳先の変更により省略',
  interrupted: '中断により省略',
  beforeStart: '翻訳の開始前のため省略',
  uncertain: '録音時点を確認できず省略',
  sourceChanged: '翻訳対象または音声認識の変更により省略',
} as const

export interface EngineDeps {
  readonly separateUnits?: boolean
  readonly transport: LlmTransport
  /** false = daily cap reached. LlmError = configuration changed. Other rejection = storage failure. */
  reserveCall(signal: AbortSignal, receipt: Receipt): Promise<boolean>
  /** Drain confirmed text that has not reached a sentence boundary yet. */
  takePending?(): readonly Unit[]
  readonly maxTokens: () => number
  /** Any pair changed. */
  onChange(): void
  /** Status for the `llm` source (null = clear). */
  onStatus(s: Status | null): void
  readonly now?: () => number
}

type MutablePair = { -readonly [K in keyof Pair]: Pair[K] }
type Request = { ctl: AbortController; sent: boolean }

/** Strips wrapping quotes some models add despite the prompt. */
export function cleanTranslation(t: string): string {
  const s = t.trim()
  const m = /^(["“「『])([\s\S]*)(["”」』])$/u.exec(s)
  if (m && !(m[2] ?? '').includes(m[1] as string)) return (m[2] ?? '').trim()
  return s
}

export function sameTarget(a: LlmRecord | undefined, b: LlmRecord | undefined): boolean {
  if (!a || !b) return a === b
  return (
    a.model === b.model &&
    a.apiStyle === b.apiStyle &&
    a.endpoint.baseUrl === b.endpoint.baseUrl &&
    credentialFor(a.endpoint) === credentialFor(b.endpoint)
  )
}

export class TranslationEngine {
  private list: MutablePair[] = []
  private readonly inFlight = new Map<MutablePair, Request>()
  private sent = new WeakSet<Pair>()
  private rejection: Rejection | null = null
  private trial = false
  private boundaryNote: string = PAIR_NOTE.changed
  private targetSince = -Infinity
  private retryAt = -Infinity
  private rateTimer: ReturnType<typeof setTimeout> | null = null
  private failStreak = 0
  private blocked: LlmFailure | null = null
  private limit: 'cap' | 'usage' | null = null
  private lastSkipAt: number | null = null
  private gen = 0
  private pumping = false
  private readonly now: () => number

  constructor(private readonly d: EngineDeps) {
    this.now = d.now ?? Date.now
  }

  get pairs(): readonly Pair[] {
    return this.list
  }

  get inFlightCount(): number {
    return this.inFlight.size
  }

  get stoppedByProvider(): 'auth' | 'quota' | null {
    return this.rejection === 'rateLimit' ? null : this.rejection
  }

  get clockBehind() {
    return this.now() < this.targetSince
  }

  /** Keep the capture boundary after expiry, even if a newer final has already arrived. */
  skipReason(startMs: number, at: number): Rejection | 'changed' | 'uncertain' | null {
    if (this.d.separateUnits && (!Number.isFinite(startMs) || startMs > at || at < this.targetSince)) return 'uncertain'
    if (startMs < this.targetSince) return 'changed'
    if (this.stoppedByProvider) return this.stoppedByProvider
    if (at < this.retryAt || startMs < this.retryAt) return 'rateLimit'
    return null
  }

  private clearRateTimer(): void {
    if (this.rateTimer !== null) clearTimeout(this.rateTimer)
    this.rateTimer = null
  }

  /** Status only: recovery never sends speech or spends a call. */
  refreshPause(): void {
    if (this.rejection !== 'rateLimit') return
    this.clearRateTimer()
    const remaining = this.retryAt - this.now()
    if (remaining > 0) {
      this.rateTimer = setTimeout(() => this.refreshPause(), remaining)
      return
    }
    this.rejection = null
    this.trial = true
    this.d.onStatus(this.okStatus())
  }

  private append(unit: Unit, at: number, note = ''): void {
    const p: MutablePair = {
      id: unit.id,
      ...(unit.tabSession !== undefined && { tabSession: unit.tabSession }),
      direction: unit.direction,
      source: unit.text,
      translation: '',
      state: note ? 'failed' : 'queued',
      note,
      at: unit.startMs ?? at,
    }
    // A delayed skipped final belongs in history, behind any resumed translations.
    const i = note ? this.list.findIndex((x) => x.at > p.at) : -1
    if (i < 0) this.list.push(p)
    else this.list.splice(i, 0, p)
  }

  omit(unit: Unit, note = this.boundaryNote) {
    this.append(unit, this.now(), note)
    this.trim()
    this.d.onChange()
  }
  enqueue(unit: Unit, at = this.now()): void {
    const reason = this.skipReason(unit.startMs ?? at, at)
    this.append(unit, at, reason === 'changed' ? this.boundaryNote : reason ? PAIR_NOTE[reason] : '')
    if (this.rejection === 'rateLimit' && at >= this.retryAt) this.refreshPause()
    this.dropOverflow()
    this.trim()
    this.d.onChange()
    this.pump()
  }

  cancelTab(session: number) {
    for (const p of this.list) {
      if (p.tabSession !== session || (p.state !== 'queued' && p.state !== 'streaming')) continue
      p.state = 'cancelled'
      p.translation = ''
      this.inFlight.get(p)?.ctl.abort()
      this.inFlight.delete(p)
    }
    this.d.onChange()
    this.pump()
  }

  /** Aborts requests in flight; queued pairs are cancelled. Pairs stay for display. */
  stop(): void {
    this.gen++
    this.clearRateTimer()
    for (const { ctl } of this.inFlight.values()) ctl.abort()
    this.inFlight.clear()
    for (const p of this.list) {
      if (p.state !== 'queued' && p.state !== 'streaming') continue
      p.state = 'cancelled'
      p.translation = ''
    }
    this.d.onChange()
  }

  /** New run: everything cleared (pairs are never persisted). */
  reset(): void {
    this.stop()
    this.list = []
    this.limit = null
    this.targetSince = -Infinity
    this.resetTarget(null)
  }

  /** Never forward earlier speech to a newly selected translation AI. */
  targetChanged(resetProvider = true, note: string = PAIR_NOTE.changed): void {
    this.boundaryNote = note
    this.gen++
    this.targetSince = this.now()
    this.skipUnfinished('changed')
    this.inFlight.clear()
    const blocked = this.d.transport.preflight('translate')
    if (resetProvider) this.resetTarget(blocked)
    else {
      this.sent = new WeakSet()
      this.blocked = blocked
      this.refreshPause()
      this.d.onStatus(this.okStatus())
      this.d.onChange()
    }
  }

  private resetTarget(blocked: LlmFailure | null): void {
    this.clearRateTimer()
    this.retryAt = -Infinity
    this.sent = new WeakSet()
    this.rejection = null
    this.trial = false
    this.failStreak = 0
    this.blocked = blocked
    this.lastSkipAt = null
    this.d.onStatus(this.okStatus())
    this.d.onChange()
  }

  private skipUnfinished(reason: Rejection | 'changed'): void {
    const note = reason === 'changed' ? this.boundaryNote : PAIR_NOTE[reason]
    for (const p of this.list) {
      if (p.state !== 'queued' && p.state !== 'streaming') continue
      const request = this.inFlight.get(p)
      if (request?.sent && reason !== 'changed') continue
      request?.ctl.abort()
      p.state = 'failed'
      p.translation = ''
      p.note = note
    }
    for (const unit of this.d.takePending?.() ?? []) this.append(unit, this.now(), note)
    this.trim()
  }

  /** Oldest waiting units beyond MAX_QUEUED are skipped (SPEC §16.1 overload). */
  private dropOverflow(): void {
    const queued = this.list.filter((p) => p.state === 'queued')
    if (queued.length <= MAX_QUEUED) return
    for (const p of queued.slice(0, queued.length - MAX_QUEUED)) {
      p.state = 'cancelled'
      p.note = PAIR_NOTE.skipped
    }
    this.lastSkipAt = this.now()
    // A cap or failure status says more; the skip shows on the pairs (phone) either way.
    if (!this.blocked && !this.limit && this.failStreak === 0)
      this.d.onStatus({ severity: 'warn', text: STATUS_TEXT.llmBehind })
  }

  /** A pending local error or limit outlasts older streams. Otherwise show a recent skip or clear. */
  private okStatus(): Status | null {
    if (this.blocked) return statusFor(new LlmError(this.blocked), this.failStreak)
    if (this.limit === 'usage') return { severity: 'error', text: STATUS_TEXT.usageFailed }
    if (this.limit === 'cap') return { severity: 'warn', text: STATUS_TEXT.llmCapTranslate }
    if (this.rejection === 'quota') return { severity: 'error', text: STATUS_TEXT.llmQuotaTranslate }
    if (this.rejection) return statusFor(new LlmError(this.rejection), this.failStreak)
    if (this.lastSkipAt !== null && this.now() - this.lastSkipAt < SKIP_WARN_MS)
      return { severity: 'warn', text: STATUS_TEXT.llmBehind }
    return null
  }

  private trim(): void {
    while (this.list.length > MAX_PAIRS) {
      const i = this.list.findIndex((p) => p.state !== 'streaming' && p.state !== 'queued')
      if (i < 0) break
      this.list.splice(i, 1)
    }
  }

  /** Merges consecutive queued pairs of the same direction behind `first` (backlog only). */
  private mergeBacklog(first: MutablePair): void {
    const i = this.list.indexOf(first)
    const cap = 2 * UNIT_CAP[first.direction === 'ja-en' ? 'ja' : 'other']
    while (i + 1 < this.list.length) {
      const next = this.list[i + 1] as MutablePair
      if (next.state !== 'queued' || next.direction !== first.direction || next.tabSession !== first.tabSession) break
      if (weight(first.source) + weight(next.source) > cap) break
      first.source = joinText(first.source, next.source)
      this.list.splice(i + 1, 1)
    }
  }

  private pump(): void {
    if (this.pumping) return
    this.pumping = true
    try {
      while (this.inFlight.size < (this.trial ? 1 : MAX_IN_FLIGHT)) {
        const first = this.list.find((p) => p.state === 'queued')
        if (!first) break
        // Merge only when more than one unit waits for this slot (slow model / fast talk).
        if (!this.d.separateUnits) this.mergeBacklog(first)
        first.state = 'streaming'
        const request = { ctl: new AbortController(), sent: false }
        this.inFlight.set(first, request)
        void this.run(first, request, this.gen)
      }
    } finally {
      this.pumping = false
    }
  }

  private context(p: MutablePair): string[] {
    const i = this.list.indexOf(p)
    return this.list
      .slice(Math.max(0, i - CONTEXT_UNITS), i)
      .filter((x) => x.tabSession === p.tabSession && this.sent.has(x))
      .map((x) => x.source)
  }

  /** Concurrent rejections share a cooldown. Only a new call after it can be a trial. */
  private reject(reason: Rejection): void {
    if (reason === 'auth' || (reason === 'quota' && this.rejection !== 'auth')) {
      this.clearRateTimer()
      this.rejection = reason
    } else if (!this.stoppedByProvider) {
      this.rejection = 'rateLimit'
      this.retryAt = this.now() + RATE_LIMIT_MS
      this.refreshPause()
    }
    this.trial = false
    this.skipUnfinished(this.rejection ?? reason)
  }

  private async run(p: MutablePair, request: Request, gen: number): Promise<void> {
    const { ctl } = request
    const done = () => {
      if (gen !== this.gen) return
      this.inFlight.delete(p)
      this.pump()
    }
    // Local config failure (record deleted/invalid, no key): no request would be sent, so no
    // daily call is reserved (same order as the cue engine's reserve, SPEC §16.1).
    const invalid = (reason: LlmFailure) => {
      p.state = 'failed'
      p.note = PAIR_NOTE.failed
      this.failStreak++
      this.blocked = reason
      this.d.onStatus(this.okStatus())
      this.d.onChange()
      return done()
    }
    const pre = this.d.transport.preflight('translate')
    if (pre !== null) return invalid(pre)
    const receipt: Receipt = {}
    let denied: 'cap' | 'usage' | null = null
    try {
      if (!(await this.d.reserveCall(ctl.signal, receipt))) denied = 'cap'
    } catch (e) {
      if (gen !== this.gen || ctl.signal.aborted) return done()
      if (e instanceof LlmError) return invalid(e.reason)
      denied = 'usage'
    }
    if (gen !== this.gen || ctl.signal.aborted) return done()
    if (denied) {
      this.blocked = null
      this.limit = denied
      for (const q of this.list)
        if (q === p || q.state === 'queued') {
          q.state = 'failed'
          q.note = PAIR_NOTE[denied]
        }
      this.d.onStatus(this.okStatus())
      this.d.onChange()
      return done()
    }
    if (this.blocked || this.limit) {
      this.blocked = null
      this.limit = null
      this.d.onStatus(this.okStatus())
    }
    if (gen !== this.gen || ctl.signal.aborted) return done()
    const call: LlmCall = {
      receipt,
      kind: 'action',
      use: 'translate',
      system: translationSystem(p.direction),
      user: translationUser(p.source, this.context(p)),
      maxTokens: this.d.maxTokens(),
    }
    const trial = this.trial
    try {
      request.sent = true
      this.sent.add(p)
      const text = await this.d.transport.stream(call, ctl.signal, (soFar) => {
        if (gen !== this.gen || ctl.signal.aborted) return
        p.translation = cleanTranslation(soFar)
        this.d.onChange()
      })
      if (gen !== this.gen || ctl.signal.aborted) return done()
      p.translation = cleanTranslation(text)
      if (p.translation === '') throw new LlmError('empty')
      p.state = 'done'
      if (trial) this.trial = false
      this.d.onStatus(this.okStatus())
      this.failStreak = 0
      this.d.onChange()
    } catch (e) {
      if (gen !== this.gen || ctl.signal.aborted) return done()
      this.sent.delete(p)
      p.translation = ''
      p.state = 'failed'
      p.note = PAIR_NOTE.failed
      this.failStreak++
      const failure = reasonOf(e)
      const reason =
        (e instanceof LlmError && e.httpStatus === 402) || (trial && failure === 'rateLimit') ? 'quota' : failure
      if (reason === 'auth' || reason === 'rateLimit' || reason === 'quota') {
        p.note = PAIR_NOTE[reason]
        this.reject(reason)
      }
      // A stream started before a newer reservation or configuration failure cannot hide it.
      this.d.onStatus(this.blocked || this.limit || this.rejection ? this.okStatus() : statusFor(e, this.failStreak))
      this.d.onChange()
    }
    done()
  }
}

function reasonOf(e: unknown): LlmFailure | null {
  if (e && typeof e === 'object' && 'reason' in e) return (e as LlmError).reason
  return null
}

export function statusFor(e: unknown, streak: number): Status {
  const r = reasonOf(e)
  if (r === 'config') return { severity: 'error', text: STATUS_TEXT.settingsMissing }
  if (r === 'noKey') return { severity: 'error', text: STATUS_TEXT.keyNeeded }
  if (r === 'auth') return { severity: 'error', text: STATUS_TEXT.llmAuthTranslate }
  if (r === 'rateLimit') return { severity: 'warn', text: STATUS_TEXT.llmRateTranslate }
  return { severity: streak >= FAILS_FOR_ERROR ? 'error' : 'warn', text: STATUS_TEXT.llmError }
}
