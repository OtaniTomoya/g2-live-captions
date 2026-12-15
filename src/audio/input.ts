import type { MicSource } from '../config'
import type { Speaker } from '../db'
import { STATUS_TEXT, type Status } from '../status'
import type { PcmFrame } from '../stt/types'

/**
 * Audio input (SPEC §2, §5.7, §8 動作チェック stage 3, §10).
 * Bridge PCM is 16 kHz, signed 16-bit little-endian, mono. Frames arrive as Uint8Array or, after
 * JSON transport, number[]; a frame may split a sample (odd byte), which is carried over.
 */

export const SAMPLE_RATE = 16_000
export const PAGE_WAIT_MS = 5000
export const MIC_PAGE_ERROR =
  'グラスの画面を準備できません。接続を確認して再試行するか、スマホのマイクを選んでください。'
/** No frames for this long while recording → noAudio (§5.7). */
export const NO_INPUT_MS = 3_000
/** Mic open: first try + 2 retries, 1 s apart (§10, I-135). */
export const MIC_RETRIES = 2
export const MIC_RETRY_DELAY_MS = 1_000

export type RawPcm = Uint8Array | ArrayBuffer | readonly number[]

/** Decodes s16le byte frames into samples, carrying an odd trailing byte to the next frame. */
export class PcmDecoder {
  private carry: number | null = null

  decode(raw: RawPcm): Int16Array {
    const bytes = raw instanceof Uint8Array ? raw : raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw
    const n = bytes.length
    const total = n + (this.carry === null ? 0 : 1)
    const out = new Int16Array(total >> 1)
    let i = 0
    let o = 0
    if (this.carry !== null && n > 0) {
      out[o++] = sample(this.carry, (bytes[0] ?? 0) & 0xff)
      i = 1
      this.carry = null
    }
    for (; i + 1 < n; i += 2) out[o++] = sample((bytes[i] ?? 0) & 0xff, (bytes[i + 1] ?? 0) & 0xff)
    if (i < n) this.carry = (bytes[i] ?? 0) & 0xff
    return o === out.length ? out : out.subarray(0, o)
  }

  reset(): void {
    this.carry = null
  }
}

const sample = (lo: number, hi: number): number => (((hi << 8) | lo) << 16) >> 16

const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1

/** s16le bytes of `samples` (exactly the view's range), for the STT wire. */
export function toLeBytes(samples: Int16Array): Uint8Array {
  if (LITTLE_ENDIAN) return new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength)
  const out = new Uint8Array(samples.length * 2)
  const dv = new DataView(out.buffer)
  for (let i = 0; i < samples.length; i++) dv.setInt16(i * 2, samples[i] ?? 0, true)
  return out
}

/** RMS in 0..1 (full scale = 1). */
export function rms(samples: Int16Array): number {
  if (samples.length === 0) return 0
  let sum = 0
  for (const s of samples) sum += s * s
  return Math.sqrt(sum / samples.length) / 32768
}

export function toSpeaker(role: unknown): Speaker {
  return role === 'self' || role === 'other' ? role : 'unknown'
}

/**
 * Frames waiting while STT is not open. Bounded by samples (default 5 s of audio); past the cap
 * the oldest frames are dropped and counted.
 */
export class PcmQueue {
  private frames: PcmFrame[] = []
  private samples = 0
  dropped = 0

  constructor(readonly maxSamples: number = 5 * SAMPLE_RATE) {}

  push(f: PcmFrame): void {
    if (f.samples.length > this.maxSamples) {
      this.dropped += this.frames.length + 1
      this.clear()
      return
    }
    this.frames.push(f)
    this.samples += f.samples.length
    while (this.samples > this.maxSamples) {
      const old = this.frames.shift()
      if (!old) break
      this.samples -= old.samples.length
      this.dropped++
    }
  }

  drain(): PcmFrame[] {
    const out = this.frames
    this.frames = []
    this.samples = 0
    return out
  }

  clear(): void {
    this.frames = []
    this.samples = 0
  }

  get length(): number {
    return this.frames.length
  }
  get queuedSamples(): number {
    return this.samples
  }
}

/** Calls onChange(true) after `ms` without frames, onChange(false) when frames return. */
export class NoInputWatchdog {
  private last = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private silent = false
  private running = false

  constructor(
    private readonly onChange: (noInput: boolean) => void,
    private readonly ms: number = NO_INPUT_MS,
    private readonly now: () => number = Date.now,
  ) {}

  start(): void {
    this.stop()
    this.running = true
    this.last = this.now()
    this.arm(this.ms)
  }

  frame(): void {
    if (!this.running) return
    this.last = this.now()
    if (this.silent) {
      this.silent = false
      this.onChange(false)
    }
    if (this.timer === null) this.arm(this.ms)
  }

  stop(): void {
    this.running = false
    this.silent = false
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
  }

  private arm(delay: number): void {
    this.timer = setTimeout(() => {
      this.timer = null
      if (!this.running) return
      const idle = this.now() - this.last
      if (idle >= this.ms) {
        if (!this.silent) {
          this.silent = true
          this.onChange(true)
        }
        return // re-armed by the next frame
      }
      this.arm(this.ms - idle)
    }, delay)
  }
}

/** Mic source rule (§10, I-135): glasses-started sessions always use the glasses mic. */
export function chooseMicSource(setting: MicSource, startedFrom: 'phone' | 'glasses'): MicSource {
  return startedFrom === 'glasses' ? 'glasses' : setting
}

/** The two bridge calls audio needs; `bridgeMic()` adapts EvenAppBridge, tests use fakes. */
export interface MicBridge {
  /** The SDK requires a created page to open the glasses mic. */
  readonly glassesReady?: boolean
  audioControl(open: boolean, source?: MicSource): Promise<boolean>
  /** Subscribes to audio frames; returns the unsubscribe function. */
  onAudio(cb: (frame: { readonly pcm: RawPcm; readonly speakerRole?: unknown }) => void): () => void
}

/** Adapter for EvenAppBridge (`audioControl`, `onEvenHubEvent` → `audioEvent`). */
export function bridgeMic(
  bridge: {
    audioControl(open: boolean, source?: never): Promise<boolean>
    onEvenHubEvent(
      cb: (e: { audioEvent?: { audioPcm: unknown; speakerRole?: unknown } | undefined }) => void,
    ): () => void
  },
  page: { readonly isCreated: boolean },
): MicBridge {
  return {
    get glassesReady() {
      return page.isCreated
    },
    // The SDK's AudioInputSource values are exactly 'glasses' | 'phone'.
    audioControl: (open, source) => bridge.audioControl(open, source as never),
    onAudio: (cb) =>
      bridge.onEvenHubEvent((e) => {
        const a = e.audioEvent
        if (!a) return
        const pcm = a.audioPcm
        if (pcm instanceof Uint8Array || pcm instanceof ArrayBuffer || Array.isArray(pcm))
          cb({ pcm: pcm as RawPcm, speakerRole: a.speakerRole })
      }),
  }
}

export type MicState =
  | { readonly kind: 'off' }
  | { readonly kind: 'opening'; readonly source: MicSource }
  | { readonly kind: 'on'; readonly source: MicSource }
  /** Open, but no frames for NO_INPUT_MS. */
  | { readonly kind: 'noAudio'; readonly source: MicSource }
  /** No native page or open failed after retries (§10). */
  | { readonly kind: 'error'; readonly source: MicSource; readonly pageMissing?: true }
  /** Close not confirmed after retries: the mic may still be open; the next stop()/start() closes again. */
  | { readonly kind: 'closeError' }

/** Status line for the `mic` source (SPEC §5.7, §5.8). null = nothing to report. */
export function micStatusLine(s: MicState): Status | null {
  if (s.kind === 'noAudio') return { severity: 'warn', text: STATUS_TEXT.noAudio }
  if (s.kind === 'error')
    return { severity: 'error', text: s.pageMissing ? STATUS_TEXT.micPageMissing : STATUS_TEXT.micError }
  if (s.kind === 'closeError') return { severity: 'error', text: STATUS_TEXT.micCloseError }
  return null
}

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const t = setTimeout(done, ms)
    function done() {
      clearTimeout(t)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })

/**
 * Mic lifecycle: open with warm-up retries, one frame subscription, decode, no-input watchdog.
 * Switching source restarts audio only (the STT stream is not touched).
 */
export class AudioInput {
  private unsub: (() => void) | null = null
  private readonly decoder = new PcmDecoder()
  private readonly watchdog: NoInputWatchdog
  private state: MicState = { kind: 'off' }
  private run: AbortController | null = null
  private source: MicSource = 'glasses'
  /** Bridge audioControl calls run strictly in order, so a stale open can never land after a close. */
  private chain: Promise<unknown> = Promise.resolve()
  /**
   * Mic possibly open, as of the last bridge call in `chain` order: set when an open is issued
   * (an open that returns false leaves it closed), cleared only by a close that returns true.
   */
  private mayBeOpen = false
  private lastFrame = -1

  /** Time of the last bridge audio frame while open (-1 = none yet). */
  get lastFrameAt(): number {
    return this.lastFrame
  }

  constructor(
    private readonly bridge: MicBridge,
    private readonly handlers: { onFrame(f: PcmFrame): void; onState(s: MicState): void },
    private readonly now: () => number = Date.now,
  ) {
    this.watchdog = new NoInputWatchdog(
      (silent) => {
        if (this.state.kind !== 'on' && this.state.kind !== 'noAudio') return
        this.setState(silent ? { kind: 'noAudio', source: this.source } : { kind: 'on', source: this.source })
      },
      NO_INPUT_MS,
      now,
    )
  }

  get current(): MicState {
    return this.state
  }

  /** The last source sent to the bridge can differ from either selection during overlapping switches. */
  get unclosedSource(): MicSource | null {
    return this.state.kind === 'closeError' ? this.source : null
  }

  /**
   * Opens `source`. Resolves true when open, false on micError, on closeError (the previous mic
   * could not be closed: no other source is opened) or when stopped/restarted meanwhile.
   */
  async start(source: MicSource): Promise<boolean> {
    this.run?.abort()
    const run = new AbortController()
    this.run = run
    const closed = await this.release(run.signal)
    if (run.signal.aborted) return false
    if (!closed) {
      this.run = null
      this.setState({ kind: 'closeError' })
      return false
    }
    this.source = source
    this.setState({ kind: 'opening', source })
    // A switch must close the previous mic even if the new one cannot open.
    if (source === 'glasses' && this.bridge.glassesReady === false) {
      this.setState({ kind: 'error', source, pageMissing: true })
      return false
    }
    for (let attempt = 0; attempt <= MIC_RETRIES; attempt++) {
      if (attempt > 0) await sleep(MIC_RETRY_DELAY_MS, run.signal)
      if (run.signal.aborted) return false
      const ok = await this.control(true, source)
      // Aborted meanwhile: whoever aborted queued audioControl(false) after this call.
      if (run.signal.aborted) return false
      if (ok) {
        this.unsub ??= this.bridge.onAudio((f) => this.onAudio(f.pcm, f.speakerRole))
        this.setState({ kind: 'on', source })
        this.watchdog.start()
        return true
      }
    }
    this.setState({ kind: 'error', source })
    return false
  }

  /** Mid-session source change: audio only (the STT stream is untouched). */
  switchSource(source: MicSource): Promise<boolean> {
    return this.start(source)
  }

  /**
   * Closes the mic. `off` only once the bridge confirmed the close; otherwise retries (§10, same
   * schedule as open) and ends in `closeError`, and a later stop()/start() tries again.
   */
  async stop(): Promise<void> {
    this.run?.abort()
    const run = new AbortController()
    this.run = run
    const closed = await this.release(run.signal)
    if (run.signal.aborted) return
    this.run = null
    this.setState(closed ? { kind: 'off' } : { kind: 'closeError' })
  }

  /**
   * Unsubscribes, stops the watchdog and closes the mic if it may be open: first try + MIC_RETRIES
   * retries, MIC_RETRY_DELAY_MS apart. Returns true when the mic is known closed.
   */
  private async release(signal: AbortSignal): Promise<boolean> {
    this.watchdog.stop()
    this.unsub?.()
    this.unsub = null
    this.decoder.reset()
    for (let attempt = 0; attempt <= MIC_RETRIES; attempt++) {
      if (attempt > 0) await sleep(MIC_RETRY_DELAY_MS, signal)
      if (signal.aborted) return false
      if (await this.control(false)) return true
    }
    return false
  }

  /** Serialized bridge call. A close is skipped (true) when the mic is known closed at its turn. */
  private control(open: boolean, source?: MicSource): Promise<boolean> {
    const p = this.chain.then(async () => {
      if (!open && !this.mayBeOpen) return true
      if (open) this.mayBeOpen = true
      try {
        const ok = open ? await this.bridge.audioControl(true, source) : await this.bridge.audioControl(false)
        if (open && ok === false) this.mayBeOpen = false
        if (!open && ok === true) this.mayBeOpen = false
        return ok === true
      } catch {
        return false
      }
    })
    this.chain = p
    return p
  }

  private onAudio(pcm: RawPcm, role: unknown): void {
    if (this.state.kind !== 'on' && this.state.kind !== 'noAudio') return
    this.lastFrame = this.now()
    const samples = this.decoder.decode(pcm)
    this.watchdog.frame()
    if (samples.length === 0) return
    this.handlers.onFrame({ samples, speaker: toSpeaker(role), at: this.now() })
  }

  private setState(s: MicState): void {
    const prev = this.state
    this.state = s
    if (prev.kind !== s.kind || ('source' in prev && 'source' in s && prev.source !== s.source))
      this.handlers.onState(s)
  }
}

/**
 * 動作チェック stage 3 (§8): frames within 3 s, and a frame at speech level while the phrase is
 * shown. Absolute floor only, no baseline: the user may speak from the first frame (a calibration
 * taken then would be speech); stage 4 verifies the speech itself.
 */
export type MicCheckResult =
  { readonly ok: true } | { readonly ok: false; readonly cause: 'noFrames' | 'silent'; readonly message: string }

export const MIC_CHECK_MESSAGE = {
  noFrames: 'マイクの音声が届いていません。グラスの接続とマイクの選択（グラス／スマホ）を確認してください',
  silent: '声が拾えていません。マイクが消音になっていないか確認し、表示された文を声に出してください',
} as const

/** Feed frames; `result(now)` once the check window ends. Pure apart from its own counters. */
export class MicCheck {
  private firstFrameAt: number | null = null
  private peak = 0

  constructor(
    private readonly startedAt: number,
    /** Absolute RMS floor that counts as speech (~ -36 dBFS). */
    private readonly speechFloor = 0.015,
  ) {}

  feed(samples: Int16Array, at: number): void {
    if (this.firstFrameAt === null) this.firstFrameAt = at
    const level = rms(samples)
    if (level > this.peak) this.peak = level
  }

  /** True once frames arrived and one reached speech level; false → keep waiting or fail. */
  get passed(): boolean {
    return this.firstFrameAt !== null && this.peak >= this.speechFloor
  }

  result(now: number): MicCheckResult | null {
    if (this.passed) return { ok: true }
    if (this.firstFrameAt === null)
      return now - this.startedAt >= NO_INPUT_MS
        ? { ok: false, cause: 'noFrames', message: MIC_CHECK_MESSAGE.noFrames }
        : null
    return null
  }

  /** Final verdict when the speaking window closes. */
  finish(): MicCheckResult {
    if (this.passed) return { ok: true }
    if (this.firstFrameAt === null) return { ok: false, cause: 'noFrames', message: MIC_CHECK_MESSAGE.noFrames }
    return { ok: false, cause: 'silent', message: MIC_CHECK_MESSAGE.silent }
  }
}
