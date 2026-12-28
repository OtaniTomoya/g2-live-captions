import type { ConversationAI, LlmRecord, MicSource, Settings, SttRecord } from '../config'
import type { CueRow, CueState, MinuteKind, Speaker } from '../db'
import type { Passage } from '../history'
import type { HistoryAnswer, HistoryStage } from '../history-answer'
import type { AudienceAction, AudienceView, AudienceViewer } from '../lifecycle/audience-reader'
import type { MoveSlide, SlideViewer } from '../lifecycle/slide-reader'
import type { Mode } from '../modes'
import type { SlideView } from '../slide-session'
import type { Severity } from '../status'

/**
 * Narrow contract between the phone UI and the session/lifecycle layer (SPEC §10, §11).
 * The UI reads observable state and calls actions; it never touches STT, LLM or the glasses
 * directly. The lifecycle PR implements the real controller; `fake-controller.ts` is used by
 * tests and `npm run dev`. Every user-facing string in this state is Japanese, short, and free
 * of keys/URLs/stacks (the UI still runs it through `redact`).
 */

export type LiveControl = 'pauseRecording' | 'pauseHints' | 'fewer' | 'normal'
export type LivePhase = 'starting' | 'live' | 'paused' | 'interrupted'

export interface LiveLine {
  readonly source?: 'tab' | undefined
  readonly participantId?: string | undefined
  readonly id: number
  readonly at: number
  readonly speaker: Speaker
  readonly text: string
  /** false = partial (replaced by the next update with the same id). */
  readonly final: boolean
}

export interface LiveCue {
  readonly code?: string
  readonly photoCredit?: import('../cues/portrait').Credit | null
  readonly sources?: import('../cues/web-answer').Sources
  readonly id: number
  readonly at: number
  readonly kind: CueRow['kind']
  /** Label without brackets: cue type label (回答 …) or quick-action label. */
  readonly label: string
  readonly text: string
  readonly trigger: string
  /** Generated while cue state was 控えめ: phone/history only. */
  readonly quiet: boolean
  /** Quick action / summary still streaming. */
  readonly streaming: boolean
}

/** Live minutes item (SPEC §18); answer '' = 未回答 for qa. */
export interface LiveMinute {
  readonly id: number
  readonly at: number
  readonly kind: MinuteKind
  readonly text: string
  readonly answer: string
}

export interface MicFailure {
  readonly message: string
  /** What the user can do, e.g. switch to the phone mic or reconnect the glasses. */
  readonly fix: string
}

export type PresentationAction =
  | number
  | 'focus'
  | 'hold'
  | 'edit'
  | 'return'
  | { leave: string }
  | { question: string; ids: string[] }
  | { confirm: string }
export interface LiveSession {
  readonly browserTab?: {
    connected: boolean
    stage: import('../browser-channel').ChannelStatus | undefined
    notice: string
    loss: boolean
    translating: boolean
  }
  readonly voiceConsent?: string
  readonly voiceState?: 'starting' | 'ready' | 'failed'
  readonly estimates?: ReadonlyMap<number, import('../stt/voice-evidence').VoiceLabel>
  readonly audioConsent?: string
  readonly archiving?: boolean
  readonly transferring?: boolean
  readonly transferIncomplete?: boolean
  readonly transferResult?: import('../audio/archive-upload').UploadOutcome
  readonly archiveFailed?: boolean
  readonly speechContext?: readonly import('../stt/hosted-tags').SpeechContext[]
  readonly ringNotes?: readonly string[]
  readonly presentation?:
    | {
        notice?: string | undefined
        hold?: import('../lifecycle/presentation-preview').QuestionView | undefined
        line: number
        total: number
        focus: boolean
        invalid: boolean
      }
    | undefined
  readonly participants?: readonly import('../db').Participant[]
  readonly speakerRevision?: number
  readonly translations?: readonly import('../translate/engine').Pair[]
  readonly translating?: boolean
  readonly translationClockWarning?: boolean
  readonly followup?: import('../followup').DraftState | undefined
  readonly ai: ConversationAI
  readonly id: string
  readonly mode: Mode
  readonly startedAt: number
  readonly phase: LivePhase
  readonly canRetryStt?: boolean
  readonly lensOff?: boolean
  readonly mic: MicSource
  readonly fewerHints?: boolean
  readonly vaultPinned?: boolean
  readonly guidance?: string
  readonly cueState: CueState
  readonly cuePausedUntil: number | null
  /** Oldest first. */
  readonly cues: readonly LiveCue[]
  /** Minutes (SPEC §18), oldest first, append-only. */
  readonly minutes: readonly LiveMinute[]
  /** §18.3: a suspended replay also disables End catch-up. */
  readonly minutesBlocked: boolean
  /** §10: the current session's save warning, even when another error wins the status line. */
  readonly saveFailed: boolean
  /** At least one row was lost even if all remaining rows can now be saved. */
  readonly saveIncomplete: boolean
  /** End would omit older speech under the §18.2 limit. */
  readonly endMinutesLimited: boolean
  /** Oldest first; the last line may be partial. */
  readonly transcript: readonly LiveLine[]
  /** Exactly the glasses status line text (composeStatus), '' when none. */
  readonly statusLine: string
  readonly statusSeverity: Severity | null
  /** §5.7: recording but no PCM frames for 3 s. */
  readonly noAudio: boolean
  readonly micError: MicFailure | null
  readonly llmCalls: number
  readonly costUsd: number | null
  /** false for 字幕のみ and 保存しない modes. */
  readonly persisted: boolean
}

export type SelfCheckStageId = 'settings' | 'glasses' | 'mic' | 'stt' | 'llm'
export type SelfCheckStageState = 'pending' | 'running' | 'stopping' | 'ok' | 'fail' | 'skipped'

export interface SelfCheckStage {
  readonly id: SelfCheckStageId
  readonly state: SelfCheckStageState
  /** Progress (stopping), cause (fail) or result detail (ok), ja. */
  readonly message: string
  /** How to fix it (fail only), ja. */
  readonly fix: string
}

export interface SelfCheckRun {
  readonly stages: readonly SelfCheckStage[]
  /** Phrase the user should say during the mic/STT stages. */
  readonly phrase: string
  readonly done: boolean
}

export interface LogLine {
  readonly at: number
  readonly source: string
  readonly text: string
}

export interface ControllerState {
  readonly asking?: boolean
  readonly reading?: boolean
  readonly presenting?: boolean
  readonly readingId?: string | null
  readonly weatherRequest?: number
  readonly displayFailed?: boolean
  readonly lastSavedId?: string | null
  readonly aiLocked?: boolean
  /** null = no session (idle). */
  readonly live: LiveSession | null
  readonly selfCheckStopping?: boolean
  readonly selfCheck: SelfCheckRun | null
  /**
   * No session and no 動作チェック, but the last mic close never confirmed (after End / 動作チェック):
   * capture may still be open. retryMic() retries the close only (SPEC §17.3). Absent = false.
   */
  readonly micCloseError?: boolean
  /** Last source that may still be open, even if a switch was interrupted by Pause or Stop. */
  readonly micCloseSource?: MicSource | null
  /** Debug log (only filled while 設定 > デバッグログ is on). */
  readonly log: readonly LogLine[]
}

export type TestResult =
  | { readonly ok: true; readonly message: string; readonly note?: string }
  | { readonly ok: false; readonly message: string }

export interface StartOptions {
  readonly lensOff?: boolean
  readonly modeId: string
  readonly mic: MicSource
  /** The phone's selection must be saved before capture, within the same page wait. */
  readonly saveSelection?: (selected: MicSource) => Promise<void>
}

export type UiCueState = 'on' | 'quiet' | 'paused' | 'off'

export interface AppController {
  joinBrowserTab?(id: string, settings: import('../config').Settings, code: string | null): boolean
  stopTab?(id: string): void
  approveTab?(id: string, compare: string, save: boolean, translate: boolean): void
  beginMatching?(token: string, generation: string): boolean
  learnVoice?(
    request: import('../stt/learn-voice').LearnRequest,
    signal: AbortSignal,
    attached: () => boolean,
    confirm: import('../stt/learn-voice').VoiceConfirmation,
  ): Promise<string>
  stopMatching?(): void
  dismissEstimate?(id: string, line: number): void
  reminder?(id: string, label: string): boolean
  readonly demo?: boolean
  /** Aborted on exit, including while the phone saves the mic choice before Start. */
  readonly startSignal?: AbortSignal
  recheckMeeting?(): void
  readonly playbackSignal?: AbortSignal
  readonly historySignal?: AbortSignal
  startPresentation?(revision: string, signal: AbortSignal, active?: () => boolean): Promise<void>
  presentationControl?(id: string, action: PresentationAction): void
  canShowAgentAnswer?(settings: Settings): boolean
  showAgentAnswer?(settings: Settings, id: string, answer: string): boolean
  openSlides?(initial: SlideView, move: MoveSlide, detached: () => void): SlideViewer | undefined
  openAudience?(initial: AudienceView, send: AudienceAction, detached: () => void): AudienceViewer | undefined
  openScript?(revision: string): boolean
  openReader?(id: string): boolean
  closeAsk?(): void
  closeReader?(): void
  getState(): ControllerState
  /** Called after every state change; returns unsubscribe. */
  subscribe(fn: () => void): () => void
  /** Rejects with an Error whose message is user-facing ja (e.g. settings incomplete). */
  startSession(opts: StartOptions): Promise<void>
  /**
   * データ削除 (SPEC §11) requires an exclusive hold through completion.
   * Refuse if absent, busy, checking a provider or still closing a microphone.
   */
  holdStarts?(reason?: 'restore' | 'privacy' | 'handoff'): (() => void) | null
  /** Only under the exclusive deletion hold. */
  clearPrivateData(): void
  pause(): Promise<void>
  /** Resumes a paused session or an interrupted (recovered) one. */
  resume(): Promise<void>
  /** Reports known omissions after the last write, including failures during End (§10). */
  end(): Promise<undefined | 'incomplete' | 'audioFailed' | 'bothIncomplete'>
  /** 'paused' = 10 min. */
  editSpeakers?(id: string, edit: import('../live-speakers').LabelEdit, active: () => boolean): Promise<boolean>
  controlLive?(id: string, command: LiveControl): Promise<boolean>
  readonly voiceSignal?: AbortSignal
  reserveVoice?(
    settings: import('../config').Settings,
    signal: AbortSignal,
  ): import('../stt/voice-capture').VoiceReservation | null
  speakPhone?(text: string | null, settings: import('../config').Settings, signal: AbortSignal): Promise<string>
  dictatePhone?(): import('../dictation').DictationHandle | undefined
  dictate?(id: string, mic?: MicSource): import('../dictation').DictationHandle | undefined
  pinNote?(id: string, note: import('../vault').VaultNote, settings: Settings, visible: () => boolean): Promise<boolean>
  unpinNote?(id: string): void
  setGuidance?(id: string, text: string): boolean
  setCueState(state: UiCueState): void
  runQuickAction(actionId: string): void
  makeDraft?: import('../followup').MakeDraft
  liveAgent?: (
    id: string,
    settings: Settings,
    parent: AbortSignal,
    visible: () => boolean,
    confirm: (text: string) => Promise<boolean>,
  ) => Promise<{ message: string; reply?: string }>
  askLive?: import('../live-question').AskLive
  liveDraft?(regenerate?: boolean): Promise<void>
  editLiveDraft?(id: string, body: string): void
  cancelLiveDraft?(): void
  runSummary(): void
  /** Mid-session mic switch (restarts audio only). */
  setLensOff?(off: boolean): Promise<void>
  beginCloudArchive?(
    token: string,
    choice: import('../audio/archive-prepare').RecordingChoice,
    signal: AbortSignal,
  ): Promise<boolean>
  cancelAudioTransfer?(): void
  beginAudioArchive?(token: string): boolean
  stopAudioArchive?(): Promise<void>
  setMic(source: MicSource): Promise<void>
  retryStt?(): Promise<void>
  retryMic(): Promise<void>
  generateSettings?: import('../settings-draft').GenerateSettings
  generateMode?: import('../generate-mode').GenerateMode
  generateRecap?: import('../recap-job').GenerateRecap
  askLibrary?(
    request: import('../library-call').LibraryRequest,
    signal: AbortSignal,
  ): Promise<import('../library-call').LibraryReply>
  askPhone?(
    request: import('../phone-chat').ChatRequest,
    signal: AbortSignal,
  ): Promise<import('../phone-chat').ChatReply>
  askHistory?(
    query: string,
    hits: Passage[],
    signal: AbortSignal,
    onReserved?: () => void,
    stage?: HistoryStage,
  ): Promise<HistoryAnswer>
  testLlm(record: LlmRecord): Promise<TestResult>
  testStt(record: SttRecord): Promise<TestResult>
  runSelfCheck(): Promise<void>
  cancelSelfCheck(): void
  clearLog(): void
}

export const SELF_CHECK_LABEL: Readonly<Record<SelfCheckStageId, string>> = {
  settings: '設定',
  glasses: 'グラスとの接続',
  mic: 'マイク',
  stt: '音声認識',
  llm: 'AI',
}
