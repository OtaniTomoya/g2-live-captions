import {
  conversationAI,
  conversationSetupMessages,
  credentialFor,
  editRecordEndpoint,
  type KeyValueStore,
  type LlmRecord,
  parseSettings,
  type Settings,
  type SttRecord,
  validateSettings,
} from '../config'
import { type AppDB, appendCue, appendSegments, createSession, finalizeSession, persists } from '../db'
import { CAPTIONS_ONLY, CUE_LABEL, isCaptionsOnly, type Mode } from '../modes'
import { REFUSAL, STATUS_TEXT } from '../status'
import type {
  AppController,
  ControllerState,
  LiveControl,
  LiveCue,
  LiveLine,
  LiveSession,
  SelfCheckStage,
  StartOptions,
  TestResult,
  UiCueState,
} from './controller'

/**
 * In-memory controller for tests and `npm run dev` (no keys, no glasses). With `autoplay` it
 * plays a short scripted conversation; tests drive it with `patchLive` instead. Calls are
 * recorded in `calls` for assertions.
 */
export interface FakeDeps {
  getSettings(): Settings
  getModes(): readonly Mode[]
  db?: AppDB | undefined
  autoplay?: boolean
  /** ms between scripted lines (autoplay). */
  stepMs?: number
}

/** An explicitly selected dev demo has separate data and never reads browser settings. */
export function demoSettings(): KeyValueStore {
  const s = parseSettings('')
  const mock = <T extends LlmRecord | SttRecord>(r: T) => editRecordEndpoint(r, r.endpoint.baseUrl, 'demo')
  let data = JSON.stringify({
    ...s,
    onboarded: true,
    llmProviders: s.llmProviders.map((r) => mock({ ...r, model: 'demo' })),
    sttProviders: s.sttProviders.map(mock),
  })
  return {
    get: async () => data,
    set: async (_, v) => {
      data = v
      return true
    },
  }
}

const SCRIPT: readonly {
  speaker: 'self' | 'other'
  text: string
  cue?: { type: keyof typeof CUE_LABEL; text: string }
}[] = [
  { speaker: 'other', text: '来週のレビュー、資料はどこまで進んでいますか？' },
  { speaker: 'self', text: '構成は固まっていて、数字の確認が残っています。' },
  {
    speaker: 'other',
    text: '前回の売上の伸びって何パーセントでしたっけ？',
    cue: { type: 'answer', text: '前回の会議では前年比12%増と共有されています。' },
  },
  { speaker: 'self', text: 'たしか12%だったと思います。' },
  {
    speaker: 'other',
    text: 'では水曜までに一度目を通しておきます。',
    cue: { type: 'followUp', text: '水曜のどの時間帯に確認するか決めておくと進めやすいです。' },
  },
]

const PHRASE = 'きょうは いい てんき ですね'

export class FakeController implements AppController {
  readonly calls: { name: string; args: unknown[] }[] = []
  private state: ControllerState = { live: null, selfCheck: null, log: [] }
  private readonly listeners = new Set<() => void>()
  private timer: ReturnType<typeof setInterval> | null = null
  private step = 0
  private seq = 1
  private selfCheckCancelled = false
  private holds = 0
  private holdReason: string = REFUSAL.deleting

  constructor(private readonly deps: FakeDeps) {}

  get demo(): boolean {
    return this.deps.autoplay === true
  }

  getState(): ControllerState {
    return this.state
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  /** Test hook: replace parts of the controller state. */
  setState(patch: Partial<ControllerState>): void {
    this.state = { ...this.state, ...patch }
    for (const fn of [...this.listeners]) fn()
  }

  /** Test hook: patch the live session (no-op when idle). */
  patchLive(patch: Partial<LiveSession>): void {
    if (this.state.live) this.setState({ live: { ...this.state.live, ...patch } })
  }

  private record(name: string, ...args: unknown[]): void {
    this.calls.push({ name, args })
    if (this.deps.getSettings().debugLog && !this.deps.getSettings().privateMode)
      this.setState({ log: [...this.state.log, { at: Date.now(), source: 'ui', text: name }].slice(-200) })
  }

  private mode(id: string): Mode | undefined {
    return isCaptionsOnly({ id }) ? CAPTIONS_ONLY : this.deps.getModes().find((m) => m.id === id)
  }

  holdStarts(reason?: 'restore' | 'privacy' | 'handoff'): (() => void) | null {
    if (this.holds || this.state.live || this.state.micCloseError || this.state.selfCheck?.done === false) return null
    this.holdReason =
      reason === 'restore'
        ? REFUSAL.restoring
        : reason === 'privacy'
          ? REFUSAL.privacySaving
          : reason === 'handoff'
            ? REFUSAL.handoff
            : REFUSAL.deleting
    this.holds++
    let held = true
    return () => {
      if (held) this.holds--
      held = false
    }
  }

  async startSession(opts: StartOptions): Promise<void> {
    if (opts.saveSelection) await opts.saveSelection(opts.mic)
    this.record('startSession', { modeId: opts.modeId, mic: opts.mic })
    if (this.holds > 0) throw new Error(this.holdReason)
    const mode = this.mode(opts.modeId)
    if (!mode) throw new Error('モードが見つかりません')
    const issues = validateSettings(this.deps.getSettings(), isCaptionsOnly(mode) ? null : undefined)
    if (issues.length > 0) throw new Error('設定が未完了です。設定タブで接続先とキーを確認してください')
    const live: LiveSession = {
      id: `s-${Date.now().toString(36)}`,
      mode,
      startedAt: Date.now(),
      phase: 'live',
      lensOff: !!opts.lensOff,
      mic: opts.lensOff ? 'phone' : opts.mic,
      ai: conversationAI(this.deps.getSettings().display),
      cueState: 'on',
      cuePausedUntil: null,
      cues: [],
      minutes: [],
      minutesBlocked: false,
      saveFailed: false,
      saveIncomplete: false,
      endMinutesLimited: false,
      transcript: [],
      statusLine: STATUS_TEXT.listening,
      statusSeverity: 'info',
      noAudio: false,
      micError: null,
      llmCalls: 0,
      costUsd: null,
      persisted: !this.deps.getSettings().privateMode && persists(mode),
    }
    this.step = 0
    this.setState({ live, lastSavedId: null })
    if (this.deps.autoplay) this.play()
  }

  private play(): void {
    this.stop()
    this.timer = setInterval(() => this.tick(), this.deps.stepMs ?? 2500)
  }

  private stop(): void {
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = null
  }

  /** Advance the script by one line (autoplay calls this; tests may too). */
  tick(): void {
    const live = this.state.live
    if (live?.phase !== 'live') return
    const line = SCRIPT[this.step % SCRIPT.length]
    if (!line) return
    this.step++
    const now = Date.now()
    const transcript: LiveLine[] = [
      ...live.transcript,
      { id: this.seq++, at: now, speaker: line.speaker, text: line.text, final: true },
    ]
    let cues = live.cues
    let { llmCalls } = live
    if (
      live.ai.showSupport &&
      line.cue &&
      !isCaptionsOnly(live.mode) &&
      (live.cueState === 'on' || live.cueState === 'quiet')
    ) {
      const cue: LiveCue = {
        id: this.seq++,
        at: now,
        kind: 'cue',
        label: CUE_LABEL[line.cue.type],
        text: line.cue.text,
        trigger: line.text,
        quiet: live.cueState === 'quiet',
        streaming: false,
      }
      cues = [...cues, cue]
      llmCalls++
    }
    this.patchLive({ transcript, cues, llmCalls })
  }

  async pause(): Promise<void> {
    this.record('pause')
    this.stop()
    this.patchLive({ phase: 'paused', statusLine: STATUS_TEXT.micOff, statusSeverity: 'info' })
  }

  async resume(): Promise<void> {
    this.record('resume')
    this.patchLive({ phase: 'live', statusLine: STATUS_TEXT.listening, statusSeverity: 'info' })
    if (this.deps.autoplay) this.play()
  }

  async end(): Promise<undefined | 'incomplete'> {
    this.record('end')
    this.stop()
    const live = this.state.live
    this.setState({ live: null })
    const db = this.deps.db
    if (!live || !db || !live.persisted) return
    await createSession(db, {
      id: live.id,
      ...(live.saveIncomplete ? { saveIncomplete: true } : {}),
      modeId: live.mode.id,
      modeName: live.mode.name,
      startedAt: live.startedAt,
      endedAt: null,
      lastActiveAt: Date.now(),
      state: {
        ai: live.ai,
        cueState: live.cueState,
        cuePausedUntil: null,
        summary: '',
        summarizedThrough: 0,
        recordingDesired: false,
        lastRecapAt: null,
        prepNote: '',
      },
      gaps: [],
      llmCalls: live.llmCalls,
      costUsd: live.costUsd,
    })
    const finals = live.transcript.filter((l) => l.final)
    if (finals.length > 0)
      await appendSegments(
        db,
        finals.map((l) => ({ sessionId: live.id, at: l.at, text: l.text, speaker: l.speaker })),
        Date.now(),
      )
    for (const c of live.cues)
      await appendCue(db, {
        sessionId: live.id,
        at: c.at,
        kind: c.kind,
        label: c.label,
        text: c.text,
        trigger: c.trigger,
        quiet: c.quiet,
      })
    const result = await finalizeSession(db, live.id, Date.now())
    if (!live.saveIncomplete && result === 'saved') this.setState({ lastSavedId: live.id })
    if (live.saveIncomplete) return 'incomplete'
    return undefined
  }

  async controlLive(id: string, command: LiveControl) {
    const live = this.state.live
    if (!live || live.id !== id || live.phase !== 'live' || !live.ai.showSupport || isCaptionsOnly(live.mode))
      return false
    if (command === 'pauseRecording') await this.pause()
    else if (command === 'pauseHints') {
      if (live.cueState === 'off' || live.cueState === 'paused') return false
      this.setCueState('paused')
    } else this.patchLive({ fewerHints: command === 'fewer' })
    return true
  }

  setGuidance(id: string, text: string) {
    if (this.state.live?.id !== id) return false
    this.patchLive({ guidance: text.trim() })
    return true
  }

  setCueState(state: UiCueState): void {
    this.record('setCueState', state)
    this.patchLive({ cueState: state, cuePausedUntil: state === 'paused' ? Date.now() + 10 * 60_000 : null })
  }

  runQuickAction(actionId: string): void {
    this.record('runQuickAction', actionId)
    const live = this.state.live
    const qa = live?.mode.quickActions.find((q) => q.id === actionId)
    if (!live?.ai.showSupport || !qa) return
    const cue: LiveCue = {
      id: this.seq++,
      at: Date.now(),
      kind: 'action',
      label: qa.label,
      text: '（デモ）直前の質問への短い答えがここに表示されます。',
      trigger: live.transcript.at(-1)?.text ?? '',
      quiet: false,
      streaming: false,
    }
    this.patchLive({ cues: [...live.cues, cue], llmCalls: live.llmCalls + 1 })
  }

  runSummary(): void {
    if (!this.state.live?.ai.showSupport) return
    this.record('runSummary')
    const live = this.state.live
    if (!live) return
    const cue: LiveCue = {
      id: this.seq++,
      at: Date.now(),
      kind: 'summary',
      label: '要約',
      text: '（デモ）ここまでの会話の要点がここに表示されます。',
      trigger: '',
      quiet: false,
      streaming: false,
    }
    this.patchLive({ cues: [...live.cues, cue], llmCalls: live.llmCalls + 1 })
  }

  async setLensOff(off: boolean): Promise<void> {
    this.patchLive({ lensOff: off, ...(off ? { mic: 'phone' as const } : {}) })
  }

  async setMic(source: 'glasses' | 'phone'): Promise<void> {
    this.record('setMic', source)
    this.patchLive({ mic: source, micError: null, noAudio: false })
  }

  async retryMic(): Promise<void> {
    this.record('retryMic')
    this.setState({ micCloseSource: null, micCloseError: false })
    this.patchLive({ micError: null, noAudio: false, statusLine: STATUS_TEXT.listening, statusSeverity: 'info' })
  }

  private async keyTest(r: LlmRecord | SttRecord): Promise<TestResult> {
    if (this.demo) return { ok: false, message: 'デモでは接続を確認できません' }
    if (credentialFor(r.endpoint) === null && r.presetId !== 'custom')
      return { ok: false, message: 'APIキーが未設定です' }
    return { ok: true, message: '接続できました' }
  }

  async testLlm(record: LlmRecord): Promise<TestResult> {
    if (this.holds) return { ok: false, message: this.holdReason }
    this.record('testLlm', record.id)
    return this.keyTest(record)
  }

  async testStt(record: SttRecord): Promise<TestResult> {
    if (this.holds) return { ok: false, message: this.holdReason }
    this.record('testStt', record.id)
    return this.keyTest(record)
  }

  async runSelfCheck(): Promise<void> {
    if (this.holds) throw new Error(this.holdReason)
    if (this.demo) throw new Error('デモでは動作チェックを実行できません')
    this.record('runSelfCheck')
    this.selfCheckCancelled = false
    const ids = ['settings', 'glasses', 'mic', 'stt', 'llm'] as const
    let stages: SelfCheckStage[] = ids.map((id) => ({ id, state: 'pending', message: '', fix: '' }))
    const set = (i: number, s: Partial<SelfCheckStage>, done = false) => {
      stages = stages.map((x, j) => (j === i ? { ...x, ...s } : x))
      this.setState({ selfCheck: { stages, phrase: PHRASE, done } })
    }
    const issues = conversationSetupMessages(this.deps.getSettings())
    for (const [i] of ids.entries()) {
      if (this.selfCheckCancelled) return
      if (i === 4 && !this.deps.getSettings().display.showSupport) {
        set(i, { state: 'skipped', message: '会話サポートがオフです。' })
        continue
      }
      set(i, { state: 'running' })
      await new Promise((res) => setTimeout(res, this.deps.autoplay ? 900 : 0))
      if (i === 0 && issues.length > 0) {
        set(0, {
          state: 'fail',
          message: issues.join('　'),
          fix: '設定タブで接続先とキーを入力してください',
        })
        stages = stages.map((x, j) => (j > 0 ? { ...x, state: 'skipped' } : x))
        this.setState({ selfCheck: { stages, phrase: PHRASE, done: true } })
        return
      }
      set(i, { state: 'ok', message: i === 3 ? `「${PHRASE}」を認識しました` : '' })
    }
    this.setState({ selfCheck: { stages, phrase: PHRASE, done: true } })
  }

  cancelSelfCheck(): void {
    this.record('cancelSelfCheck')
    this.selfCheckCancelled = true
    this.setState({ selfCheck: null })
  }

  clearLog(): void {
    this.setState({ log: [] })
  }

  clearPrivateData(): void {
    this.selfCheckCancelled = true
    this.calls.length = 0
    this.setState({ selfCheck: null, log: [], lastSavedId: null })
  }

  dispose(): void {
    this.stop()
  }
}
