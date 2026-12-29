import type { EvenHubEvent } from '@evenrealities/even_hub_sdk'
import {
  AudioInput,
  bridgeMic,
  MIC_PAGE_ERROR,
  type MicBridge,
  type MicState,
  micStatusLine,
  PAGE_WAIT_MS,
} from '../audio/input'
import type { Recognition } from '../config'
import {
  containsIntegrationKey,
  type LlmRecord,
  llmForUse,
  type MicSource,
  recognition,
  type Settings,
  type SttRecord,
  unsafeSpeechModel,
  validateSettings,
  validateSttRecord,
} from '../config'
import { type AppDB, type Receipt, takeDailyCall, watchDailyUsage } from '../db'
import { type LensInput, toLensInput } from '../glasses/input'
import { GlassesRenderer, type LensBridge } from '../glasses/renderer'
import { testLlmConnection } from '../llm/check'
import { createLlmTransport, LlmError, type LlmTransport } from '../llm/client'
import { pickStatus, report, type Severity, STATUS_TEXT, type StatusBoard } from '../status'
import { manualRetryOnly, sttStatusLine } from '../stt/check'
import type { SttTuning } from '../stt/deepgram'
import { FallbackStt } from '../stt/fallback'
import { speechBudget } from '../stt/gemini'
import { LocalStt } from '../stt/local'
import { SttSession } from '../stt/session'
import { createStt, testSttConnection } from '../stt/soniox'
import type { SttEngine, SttEvent, SttStatus } from '../stt/types'
import type { AppController, ControllerState, StartOptions, TestResult, UiCueState } from '../ui/controller'
import { PAIR_NOTE, type Pair, sameTarget, TranslationEngine } from './engine'
import { composeTranslateFrame } from './lens'
import { type Unit, UnitBuilder } from './units'

/**
 * Translation-mode controller (SPEC §16): wires mic → multilingual STT → units → LLM → lens and
 * phone. Implements AppController so the reused settings screens (provider tests, about) work;
 * the session/cue methods are unavailable in this build.
 */

export interface TranslateBridge extends LensBridge {
  audioControl(open: boolean, source?: never): Promise<boolean>
  onEvenHubEvent(cb: (e: EvenHubEvent) => void): () => void
  shutDownPageContainer(exitMode?: number): Promise<boolean>
}

export type SttFactory = (record: SttRecord, emit: (e: SttEvent) => void, tuning: SttTuning) => SttEngine

export interface TranslateDeps {
  /** null = opened outside the Even app (browser dev). */
  readonly bridge: TranslateBridge | null
  readonly settingsCurrent?: () => Promise<boolean>
  readonly getSettings: () => Settings
  /** Subscribe to settings changes (store). */
  readonly subscribeSettings?: (fn: () => void) => () => void
  readonly db: AppDB
  readonly sttFactory?: SttFactory
  readonly transport?: LlmTransport
  readonly now?: () => number
  /** Lens write pacing (tests pass 0). */
  readonly textIntervalMs?: number
  readonly testStt?: typeof testSttConnection
  readonly testLlm?: typeof testLlmConnection
  /** Foreground check window for mic frames (tests pass a small value). */
  readonly resumeCheckMs?: number
  /** Exclusive use (SPEC §17.3): a refusal text while another run exists, else null. */
  readonly refuse?: () => string | null
  /** An exit gesture while stopping goes to the owner of the main Start screen (§17.4). */
  readonly startSignal?: () => AbortSignal
  /**
   * Full build (SPEC §17.4): the run stopped because the active STT record became unusable. The
   * lens goes back to main, so main shows the reason on its Start; the phone 翻訳 tab keeps it too.
   */
  readonly onSettingsStop?: () => void
}

export interface TranslateState {
  readonly running: boolean
  readonly busy: boolean
  /** The run ended but its mic close never confirmed: capture may be open; 再試行 retries the close. */
  readonly closeError: boolean
  readonly bridge: boolean
  readonly mic: MicSource
  readonly pairs: readonly Pair[]
  readonly partial: string
  readonly pendingSource: string
  readonly statusLine: string
  readonly statusSeverity: Severity | null
  readonly sttError: boolean
  readonly stoppedByProvider: 'auth' | 'quota' | null
  readonly todayCalls: number | null | undefined
}

/** On foreground, an `on` mic with no frame within this window is treated as stalled (SPEC §16.1). */
export const RESUME_CHECK_MS = 1500

export const TRANSLATE_HINTS: readonly string[] = ['ja', 'en']

export const START_ERROR = {
  noBridge: 'グラスと接続できません（Evenアプリから開いてください）',
  settings: '設定が未完了です。設定タブでAIと音声認識の接続先・キーを確認してください',
  notInBuild: 'この版では翻訳だけが使えます',
} as const

/** STT record used by translation: forced language=multi (SPEC §16.1). */
export function translationSttRecord(r: SttRecord): SttRecord {
  return r.presetId === 'soniox'
    ? { ...r, languageMode: 'multi', spokenLanguages: [...TRANSLATE_HINTS], restrictLanguages: false }
    : { ...r, languageMode: 'multi' }
}

function sttKey(r: Recognition | undefined): string {
  if (r && 'local' in r) return 'local:' + r.local
  return r ? JSON.stringify([r.id, r.presetId, r.endpoint, r.model]) : ''
}

export class TranslateController implements AppController {
  private readonly listeners = new Set<() => void>()
  private board: StatusBoard = {}
  private background = false
  private running = false
  private runGen = 0
  private busy = false
  private mic: MicSource
  private micStartGen = -1
  private micSwitch: { gen: number; done: Promise<void> } | null = null
  /** settings.mic as last seen: only a change of the setting itself moves a running capture. */
  private settingsMic: MicSource
  /** True while start() waits for the glasses page: STT/mic changes are left to start(). */
  private awaitingPage = false
  private partial = ''
  private todayCalls: number | null | undefined
  private readonly usage: ReturnType<typeof watchDailyUsage>
  private readonly speech = new SttSession((event) => this.onStt(event))
  private hostedSession = ''
  private sttRecordKey = ''
  /** Last STT status kind of the current engine (resume restarts gaveUp/error). */
  private manualRetry = false
  private sttKind: SttStatus['kind'] = 'idle'
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private reserveChain: Promise<unknown> = Promise.resolve()
  private readonly units = new UnitBuilder()
  /** Only a boundary for the latest eligible final can flush pending speech. */
  private acceptEndAfter = Infinity
  private readonly transport: LlmTransport
  private readonly engine: TranslationEngine
  private target: LlmRecord | undefined
  private targetEpoch = 0
  private readonly renderer: GlassesRenderer | null
  private readonly audio: AudioInput | null
  private readonly unsubs: (() => void)[] = []
  private readonly now: () => number
  private readonly sttFactory: SttFactory
  private readonly emptyControllerState: ControllerState = { live: null, selfCheck: null, log: [] }
  private disposed = false
  private recovering: Promise<void> | null = null

  constructor(private readonly d: TranslateDeps) {
    this.now = d.now ?? (() => Date.now())
    this.sttFactory =
      d.sttFactory ?? ((r, emit, tuning) => createStt(r, emit, { ...tuning, ...speechBudget(d, this.now) }))
    this.mic = d.getSettings().mic
    this.settingsMic = this.mic
    const transport = d.transport ?? createLlmTransport(d.getSettings)
    this.transport = transport
    this.engine = new TranslationEngine({
      transport,
      reserveCall: (signal, receipt) => this.reserveCall(signal, transport, receipt),
      takePending: () => {
        this.clearIdle()
        return this.units.flush()
      },
      maxTokens: () => d.getSettings().caps.actionMaxTokens,
      onChange: () => this.changed(),
      onStatus: (s) => this.setStatus('llm', s),
      now: this.now,
    })
    const b = d.bridge
    if (b) {
      this.renderer = new GlassesRenderer(b, {
        settings: () => d.getSettings(),
        ...(d.textIntervalMs !== undefined ? { textIntervalMs: d.textIntervalMs } : {}),
        onError: () => this.setStatus('display', { severity: 'warn', text: STATUS_TEXT.lensWriteFailed }),
        onRecover: () => {
          if (!this.renderer?.hasFailedWrites) this.setStatus('display', null)
        },
      })
      const micBridge: MicBridge = bridgeMic(b, this.renderer)
      this.audio = new AudioInput(
        micBridge,
        {
          onFrame: (f) => this.speech.current?.push({ ...f, translationEpoch: this.targetEpoch }),
          onState: (s) => this.onMicState(s),
        },
        this.now,
      )
      this.unsubs.push(
        b.onEvenHubEvent((e) => {
          const input = toLensInput(e)
          if (e.listEvent && input?.kind === 'gesture' && input.gesture.kind === 'click') return
          if (input) void this.onLensInput(input)
        }),
      )
    } else {
      this.renderer = null
      this.audio = null
      this.board = report(this.board, 'settings', { severity: 'error', text: STATUS_TEXT.noBridge })
    }
    if (d.subscribeSettings) this.unsubs.push(d.subscribeSettings(() => void this.onSettingsChanged()))
    this.render()
    this.usage = watchDailyUsage(d.db, this.now, (row) => {
      this.todayCalls = row ? row.llmCalls : row
      for (const fn of [...this.listeners]) fn()
    })
    this.unsubs.push(this.usage.dispose)
  }

  // ---- observable state ----

  /** A run exists, incl. starting, stopping and an unconfirmed mic close after it (SPEC §17.3). */
  get active(): boolean {
    return this.running || this.busy || this.closeFailed
  }

  /** Lens owner in the full build (SPEC §17.4): running, or showing an unconfirmed mic close. */
  reminder(id: string, label: string) {
    return (
      this.renderer?.reminder(id, label, () => !this.background && this.running && !this.d.getSettings().privateMode) ??
      false
    )
  }
  get holdsLens(): boolean {
    return this.running || this.closeFailed
  }

  /** The run ended but its mic close never confirmed (SPEC §16.1, §17.4). */
  private get closeFailed(): boolean {
    return !this.running && this.audio?.current.kind === 'closeError'
  }

  getTranslateState(): TranslateState {
    const picked = pickStatus(this.board)
    return {
      running: this.running,
      busy: this.busy,
      closeError: this.closeFailed,
      bridge: this.d.bridge !== null,
      mic: this.audio?.unclosedSource ?? (this.running || this.busy ? this.mic : this.d.getSettings().mic),
      pairs: this.engine.pairs,
      partial: this.partial,
      pendingSource: this.units.pendingText,
      statusLine: picked?.status.text ?? '',
      statusSeverity: picked?.status.severity ?? null,
      sttError: this.board.stt?.severity === 'error',
      stoppedByProvider: this.running ? this.engine.stoppedByProvider : null,
      todayCalls: this.todayCalls,
    }
  }

  getState(): ControllerState {
    return this.emptyControllerState
  }

  clearPrivateData(): void {
    if (this.active) return
    this.transport.clearPrivateData?.()
    this.sttRecordKey = ''
    this.partial = ''
    this.units.reset()
    this.board = this.board.display ? { display: this.board.display } : {}
    if (!this.d.bridge) this.board = report(this.board, 'settings', { severity: 'error', text: STATUS_TEXT.noBridge })
    this.engine.reset()
    this.usage.refresh()
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private changed(): void {
    this.render()
    for (const fn of [...this.listeners]) fn()
  }

  private setStatus(source: 'mic' | 'stt' | 'settings' | 'display' | 'llm', s: Parameters<typeof report>[2]): void {
    this.board = report(this.board, source, s)
    this.changed()
  }

  private render(): void {
    if (!this.renderer || this.disposed) return
    const picked = pickStatus(this.board)
    this.renderer.show(
      composeTranslateFrame({
        screen: this.running ? 'running' : this.closeFailed ? 'closeError' : 'start',
        pairs: this.engine.pairs,
        pendingSource: this.units.pendingText,
        partial: this.partial,
        status: picked?.status.text ?? null,
      }),
    )
  }

  // ---- translation run ----

  /** Starts translating. Rejects with a user-facing ja message. */
  async start(from: 'phone' | 'glasses' = 'phone'): Promise<void> {
    if (this.running || this.disposed || this.closeFailed) return
    const page = this.renderer?.whenCreated(PAGE_WAIT_MS)
    if (this.speech.stopping) {
      const pending = this.d.refuse?.()
      if (pending) throw new Error(pending)
      const previous = this.runGen
      const signal = this.d.startSignal?.()
      await this.speech.stopping
      if (signal?.aborted || previous !== this.runGen || this.disposed || this.closeFailed) return
    }
    if (!this.d.bridge || !this.audio || !this.renderer) throw new Error(START_ERROR.noBridge)
    const refusal = this.d.refuse?.()
    if (refusal) throw new Error(refusal)
    const settings = this.d.getSettings()
    if (validateSettings(settings, 'translate').length > 0) {
      this.setStatus('settings', { severity: 'error', text: STATUS_TEXT.settingsMissing })
      throw new Error(START_ERROR.settings)
    }
    if (!recognition(settings)) throw new Error(START_ERROR.settings)
    const gen = ++this.runGen
    this.busy = true
    this.board = report(report(report(this.board, 'settings', null), 'llm', null), 'mic', null)
    this.engine.reset()
    this.units.reset()
    this.partial = ''
    this.target = llmForUse(settings, 'translate')
    this.hostedSession = crypto.randomUUID()
    this.running = true
    this.mic = from === 'glasses' ? 'glasses' : settings.mic
    this.settingsMic = settings.mic
    this.awaitingPage = true
    this.changed()
    try {
      // The glasses mic needs the start-up page (SPEC §2); never wait forever for it.
      const ready = await page
      if (gen !== this.runGen) return
      this.awaitingPage = false
      const blocked = this.d.refuse?.()
      if (blocked) throw new Error(blocked)
      if (this.mic === 'glasses' && !ready) throw new Error(MIC_PAGE_ERROR)
      // Settings may have changed during the wait (SPEC §16.1): use the record active now.
      const record = recognition(this.d.getSettings())
      if (!record || (!('local' in record) && validateSttRecord(translationSttRecord(record)).length > 0)) {
        this.setStatus('settings', { severity: 'error', text: STATUS_TEXT.settingsMissing })
        throw new Error(START_ERROR.settings)
      }
      const stt = await this.startStt(record)
      // Stale run: touch only our own engine. stop() already detached and stopped it unless it is
      // still current; a newer run's engine and mic are never touched (its mic run aborted ours).
      if (gen !== this.runGen) return void (this.speech.current === stt ? await this.speech.stop() : undefined)
      const beforeOpen = this.d.refuse?.()
      if (beforeOpen) throw new Error(beforeOpen)
      this.micStartGen = gen
      await this.audio.start(this.mic)
      while (gen === this.runGen && this.micSwitch?.gen === gen) await this.micSwitch.done
    } catch (e) {
      // A failed start leaves nothing running; the status line keeps the cause.
      if (gen === this.runGen) {
        this.busy = false
        await this.stop()
      }
      throw e
    } finally {
      if (gen === this.runGen) {
        this.busy = false
        this.awaitingPage = false
      }
      this.changed()
    }
  }

  async stop(): Promise<void> {
    // Also invalidate a start waiting for a previous stop to finish.
    ++this.runGen
    // Not running: only retry a mic close that never confirmed (closeError keeps capture possibly open).
    if (!this.running) {
      if (this.speech.stopping) return this.speech.stopping
      if (this.audio?.current.kind === 'closeError' && !this.busy) {
        await this.speech.stop(this.audio)
        this.changed()
      }
      return
    }
    this.running = false
    this.target = undefined
    this.busy = true
    this.awaitingPage = false
    this.clearIdle()
    // Pending speech is discarded on stop (no request after the user asked to stop).
    this.units.reset()
    this.partial = ''
    const closing = this.speech.stop(this.audio)
    this.engine.stop()
    this.sttKind = 'idle'
    this.board = report(report(this.board, 'stt', null), 'llm', null)
    this.changed()
    try {
      await closing
    } finally {
      this.busy = false
      this.changed()
    }
  }

  /** Mid-run: audio only. While start() waits for the page, start() opens the chosen source. */
  async setMic(source: MicSource): Promise<void> {
    const gen = this.runGen
    const inflight = this.micSwitch?.gen === gen ? this.micSwitch : null
    // Same target while a switch runs: join it, never restart capture.
    if (inflight && source === this.mic) return inflight.done
    this.mic = source
    this.changed()
    if (!this.running || !this.audio || this.micStartGen !== gen || this.runGen !== gen) return
    const entry = { gen, done: this.doSwitchMic(this.audio, source, gen) }
    this.micSwitch = entry
    try {
      await entry.done
    } finally {
      if (this.micSwitch === entry) this.micSwitch = null
    }
  }

  private async doSwitchMic(audio: AudioInput, source: MicSource, gen: number): Promise<void> {
    const ok = await audio.switchSource(source)
    // Old mic could not be closed, so the new one was never opened: show what is still capturing.
    if (!ok && gen === this.runGen && this.mic === source && audio.unclosedSource) {
      this.mic = audio.unclosedSource
      this.changed()
    }
  }

  /** LONG_PRESS / phone: fresh STT connection (also leaves sttGaveUp). */
  async retryStt(): Promise<void> {
    if (!this.running || this.busy) return
    this.speech.flushStable()
    if (this.speech.current) await this.speech.current.restart()
    else {
      const r = recognition(this.d.getSettings())
      if (r) await this.startStt(r)
    }
  }

  /**
   * Foreground enter / page visible (SPEC §16.1): reopen a mic that is off/error/noAudio, or that
   * reads `on` but delivers no frame within RESUME_CHECK_MS (native capture killed in background
   * gives no close event). Concurrent calls share one check.
   */
  recover(): Promise<void> {
    if (this.renderer?.hasFailedWrites) this.render()
    this.usage.refreshIfNeeded()
    if (this.running) this.engine.refreshPause()
    this.recovering ??= this.recoverMic().finally(() => {
      this.recovering = null
    })
    return this.recovering
  }

  private async recoverMic(): Promise<void> {
    const audio = this.audio
    // A run that ended with an unconfirmed mic close: retry the close only (never reopen).
    if (this.closeFailed) return this.stop()
    if (!this.running || !audio || this.busy) return
    const gen = this.runGen
    // STT that gave up (or failed) in background gets a fresh connection on resume (SPEC §9).
    if (
      !(this.speech.current instanceof FallbackStt) &&
      (this.sttKind === 'gaveUp' || (this.sttKind === 'error' && !this.manualRetry))
    ) {
      this.sttKind = 'connecting'
      await this.retryStt()
      if (gen !== this.runGen || !this.running) return
    }
    if (audio.current.kind === 'on') {
      const since = this.now()
      await new Promise((r) => setTimeout(r, this.d.resumeCheckMs ?? RESUME_CHECK_MS))
      if (gen !== this.runGen || !this.running || audio.lastFrameAt >= since) return
    }
    const k = audio.current.kind
    if (k === 'opening') return
    await audio.start(this.mic)
  }

  private readonly pageLifetime = new AbortController()
  async dispose(): Promise<void> {
    this.pageLifetime.abort()
    this.disposed = true
    for (const u of this.unsubs.splice(0)) u()
    await this.stop()
    this.renderer?.dispose()
  }

  private startStt(record: Recognition): Promise<SttEngine | undefined> {
    this.speech.flushStable()
    this.sttRecordKey = sttKey(record)
    this.sttKind = 'idle'
    const replacing = this.speech.current !== null
    const opening = this.speech.start((emit) => {
      if ('local' in record) return new LocalStt(this.d.db, emit, record.local)
      if (this.d.getSettings().localSpeech) throw new Error('端末内の認識を選択中です。')
      const lang = this.d.getSettings().fallbackSpeech
      const create = (cb: (e: SttEvent) => void) =>
        this.sttFactory(translationSttRecord(record), cb, {
          ...(record.presetId === 'hosted' && { hostedSession: this.hostedSession }),
          languageHints: TRANSLATE_HINTS,
          preferWordStart: true,
        })
      return lang ? new FallbackStt(create, (cb) => new LocalStt(this.d.db, cb, lang), emit) : create(emit)
    })
    if (replacing) {
      this.partial = ''
      this.onStt({ type: 'status', status: { kind: 'connecting' } })
    }
    return opening
  }

  private onStt(e: SttEvent): void {
    if (!this.running) return
    switch (e.type) {
      case 'partial':
        this.partial = e.text
        this.changed()
        return
      case 'final': {
        this.partial = ''
        const at = this.now()
        const uncertain = e.translationEpoch !== undefined && e.translationEpoch !== this.targetEpoch
        const skipped = uncertain || this.engine.skipReason(e.startMs, at)
        this.acceptEndAfter = skipped ? Infinity : e.startMs
        const units = skipped
          ? this.units.isolatedFinal(e.text, e.language, at, e.startMs)
          : this.units.final(e.text, e.language, at, e.startMs)
        for (const unit of units) {
          if (uncertain)
            this.engine.omit(unit, (e.translationEpoch ?? -1) < 0 ? PAIR_NOTE.uncertain : PAIR_NOTE.changed)
          else this.engine.enqueue(unit, at)
        }
        this.armIdle()
        this.changed()
        return
      }
      case 'utteranceEnd':
        if (e.at <= this.acceptEndAfter) return
        this.emitUnits(this.units.utteranceEnd())
        this.armIdle()
        this.changed()
        return
      case 'status':
        this.manualRetry = manualRetryOnly(e.status)
        this.sttKind = e.status.kind
        this.setStatus('stt', sttStatusLine(e.status))
        return
      case 'results':
        return
    }
  }

  private emitUnits(units: readonly Unit[]): void {
    for (const u of units) this.engine.enqueue(u)
  }

  private armIdle(): void {
    this.clearIdle()
    const at = this.units.deadline()
    if (at === null) return
    this.idleTimer = setTimeout(
      () => {
        this.idleTimer = null
        if (!this.running) return
        this.emitUnits(this.units.tick(this.now()))
        this.armIdle()
        this.changed()
      },
      Math.max(0, at - this.now()),
    )
  }

  private clearIdle(): void {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer)
    this.idleTimer = null
  }

  private onMicState(s: MicState): void {
    this.setStatus('mic', micStatusLine(s))
  }

  private async onSettingsChanged(): Promise<void> {
    const s = this.d.getSettings()
    const micChanged = s.mic !== this.settingsMic
    this.settingsMic = s.mic
    if (!this.running) {
      if (!this.busy && !this.closeFailed) this.mic = s.mic
      if (this.board.settings?.text === STATUS_TEXT.settingsMissing && validateSettings(s, 'translate').length === 0)
        this.setStatus('settings', null)
      this.changed()
      return
    }
    const r = recognition(s)
    // Active STT record deleted or left without a usable key/model mid-run: stop everything (no
    // stream keeps a deleted key) and say why (SPEC §16.1).
    if (!r || (!('local' in r) && validateSttRecord(translationSttRecord(r)).length > 0)) {
      // Before stop(): the lens returns to main there, and this renderer is hidden from then on.
      this.d.onSettingsStop?.()
      this.board = report(this.board, 'settings', { severity: 'error', text: STATUS_TEXT.settingsMissing })
      await this.stop()
      return
    }
    const target = llmForUse(s, 'translate')
    const changed = !sameTarget(this.target, target)
    this.target = target
    if (changed) {
      this.targetEpoch++
      this.engine.targetChanged()
    }
    await Promise.all([
      // Mic chosen on any screen (e.g. 設定 → 音声認識) moves the running capture (SPEC §16.1).
      micChanged && s.mic !== this.mic ? this.setMic(s.mic) : undefined,
      // During the page wait start() reads the record active after the wait.
      !this.awaitingPage && sttKey(r) !== this.sttRecordKey ? this.startStt(r) : undefined,
    ])
  }

  private async onLensInput(input: LensInput): Promise<void> {
    if (input.kind === 'lifecycle') {
      if (input.event === 'systemExit' || input.event === 'abnormalExit') await this.stop()
      else if (input.event === 'foregroundExit') {
        this.background = true
        this.reminder('', '')
      } else if (input.event === 'foregroundEnter') {
        this.background = false
        await this.recover()
      }
      return
    }
    if (input.kind !== 'gesture') return
    const g = input.gesture.kind
    if (!this.running) {
      // Unconfirmed mic close after a run (SPEC §17.4): CLICK retries the close only.
      if (g === 'click' && this.closeFailed) await this.stop()
      else if (g === 'click') await this.start('glasses').catch(() => {})
      else if (g === 'doubleClick') {
        ++this.runGen
        try {
          await this.d.bridge?.shutDownPageContainer(1)
        } catch {
          // The OS exit dialog is optional; nothing else to do.
        }
      }
      return
    }
    if (g === 'doubleClick') await this.stop()
    else if (g === 'longPress') await this.retryStt()
  }

  // ---- daily cap (SPEC §16.1) ----

  private reserveCall(signal: AbortSignal, transport: LlmTransport, receipt: Receipt): Promise<boolean> {
    const p = this.reserveChain.then(async () => {
      if (signal.aborted) return false
      const validate = () => {
        const pre = transport.preflight('translate')
        if (pre !== null) throw new LlmError(pre)
      }
      const cap = () => this.d.getSettings().caps.dailyCalls
      try {
        const r = await takeDailyCall(this.d.db, this.now, cap, signal, { validate, receipt })
        this.usage.refreshIfNeeded()
        return r.ok
      } catch (e) {
        // A failed write need not prevent reading the total. Only the watcher owns that value.
        if (!signal.aborted && !(e instanceof LlmError)) this.usage.refresh()
        throw e
      }
    })
    this.reserveChain = p.catch(() => {})
    return p
  }

  // ---- AppController (settings screens) ----

  async testLlm(record: LlmRecord): Promise<TestResult> {
    if (this.d.settingsCurrent && !(await this.d.settingsCurrent()))
      return { ok: false, message: '設定を確認できません。開き直してください。' }
    if (containsIntegrationKey(record.endpoint.apiKey, this.d.getSettings()))
      return { ok: false, message: '他の連携用のキーは使用できません' }
    const r = await (this.d.testLlm ?? testLlmConnection)(record, this.d.getSettings(), {
      db: this.d.db,
      now: this.now,
      dailyCap: () => this.d.getSettings().caps.dailyCalls,
    })
    if (!r.ok) return { ok: false, message: r.message }
    return r.note ? { ok: true, message: r.message, note: r.note } : { ok: true, message: r.message }
  }

  async testStt(record: SttRecord): Promise<TestResult> {
    if (this.d.settingsCurrent && !(await this.d.settingsCurrent()))
      return { ok: false, message: '設定を確認できません。開き直してください。' }
    if (containsIntegrationKey(record.endpoint.apiKey, this.d.getSettings()))
      return { ok: false, message: '他の連携用のキーは使用できません' }
    if (unsafeSpeechModel(record, this.d.getSettings())) return { ok: false, message: 'モデル名にキーは使えません' }
    if (this.d.getSettings().localSpeech) return { ok: false, message: '端末内の認識を選択中です。' }
    const r = await (this.d.testStt
      ? this.d.testStt(translationSttRecord(record))
      : testSttConnection(translationSttRecord(record), {
          ...speechBudget(this.d, this.now),
          signal: this.pageLifetime.signal,
        }))
    return r.result === 'ok' ? { ok: true, message: r.message } : { ok: false, message: r.message }
  }

  async startSession(_opts: StartOptions): Promise<void> {
    await this.start('phone')
  }
  async pause(): Promise<void> {
    throw new Error(START_ERROR.notInBuild)
  }
  async resume(): Promise<void> {
    throw new Error(START_ERROR.notInBuild)
  }
  async end(): Promise<undefined> {
    await this.stop()
  }
  setCueState(_state: UiCueState): void {}
  runQuickAction(_actionId: string): void {}
  runSummary(): void {}
  async retryMic(): Promise<void> {
    if (this.busy) return
    if (this.running && this.audio) await this.audio.start(this.mic)
    else await this.stop()
  }
  async runSelfCheck(): Promise<void> {
    throw new Error(START_ERROR.notInBuild)
  }
  cancelSelfCheck(): void {}
  clearLog(): void {}
}
