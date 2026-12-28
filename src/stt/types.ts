export type Speaker = 'self' | 'other' | 'unknown'
export type MicSource = 'glasses' | 'phone'

/**
 * Speech-to-text engine contract (SPEC §8, §9). Events carry only transcript data and short,
 * fixed Japanese reasons — never a key, URL or raw SDK error text.
 */

/** Short fixed ja reasons (never interpolated with SDK/server text). */
export const STT_REASON = {
  keyNeeded: 'キーを入れ直してください',
  badEndpoint: '接続先の設定を確認してください',
  gaveUp: '音声認識に接続できません',
  local: '端末内の認識を再試行してください',
  failed: '音声認識を開始できません',
  storage: '利用回数を記録できません',
  quota: '音声認識の利用上限です',
} as const
export type SttReason = (typeof STT_REASON)[keyof typeof STT_REASON]

export type SttStatus = { fallback?: 'loading' | 'active' | 'returning' | 'lost' } & (
  | { readonly kind: 'idle' }
  | { readonly kind: 'connecting' }
  | { readonly kind: 'listening' }
  /** `failedCycles` = consecutive connections that ended without Results (§9). */
  | {
      readonly kind: 'reconnecting'
      readonly failedCycles: number
      /** `service` = the last cycle ended by a server error (SPEC §5.8 `sttService`); absent = network. */
      readonly cause?: 'network' | 'service'
    }
  /** Recovery budget exhausted; stays here until restart() (LONG_PRESS, lens 再接続, settings save, resume). */
  | { readonly kind: 'gaveUp'; readonly reason: SttReason }
  /** Cannot start at all (missing key, invalid endpoint, SDK refused). No reconnects. */
  | { readonly kind: 'error'; readonly reason: SttReason }
)
export type SttTail = { lines: SttText[]; incomplete: boolean }
export interface SttText {
  /** On-device VAD onset without the local recognizer's pre-roll. Only for speaker matching. */
  readonly voiceStartMs?: number
  /** Local to this conversation. Never included in provider payloads. */
  readonly translationEpoch?: number
  readonly searchEpoch?: number
  /** Translation and web decision: reliable first spoken audio after leading silence (§16.1, §39). */
  readonly translationStartMs?: number
  readonly text: string
  readonly speaker: Speaker
  /** ms epoch of the first / last audio the text covers (capture time). */
  readonly startMs: number
  readonly endMs: number
  /** Base language code ('ja', 'en', …) when the STT reports it in multilingual mode. */
  readonly language?: string
}

export type SttEvent =
  /** Unstable text of the current utterance; replaces the previous partial. Empty text clears it. */
  | ({ readonly type: 'partial' } & SttText)
  /** Stable text; the current partial is cleared. A final spanning a speaker change is split. */
  | ({ readonly type: 'final' } & SttText)
  /** The speaker finished an utterance (speech_final or UtteranceEnd), once per utterance. */
  | { readonly type: 'utteranceEnd'; readonly at: number }
  /** Any Results message arrived (also empty ones); used by 動作チェック stage 4. */
  | { readonly type: 'results'; readonly isFinal: boolean; readonly hasSpeech: boolean }
  | { readonly type: 'status'; readonly status: SttStatus }

/** One PCM frame: 16 kHz, signed 16-bit, mono samples, with the bridge's speaker role. */
export interface PcmFrame {
  /** Sample-position timing, without bridge arrival jitter. */
  readonly sampleTimed?: boolean
  /** Local to this conversation. Never included in provider payloads. */
  readonly translationEpoch?: number
  readonly searchEpoch?: number
  readonly samples: Int16Array
  readonly speaker: Speaker
  /** ms epoch when the frame was received from the bridge. */
  readonly at: number
}

/**
 * One speech-to-text session. Lifecycle: start() → push()* → stop().
 * push() before start(), after stop() or while gaveUp/error is dropped; while connecting it goes
 * to a bounded queue (oldest dropped). restart() is the only way out of gaveUp.
 */
export interface SttEngine {
  /** Explicit finish only. Halt input, return remaining finals, or undefined on interruption. */
  finish?: (() => Promise<SttTail | undefined>) | undefined
  /** Cloud finalization is opt-in for dictation only, never background teardown. */
  finishDictation?: (() => Promise<SttTail | undefined>) | undefined
  takeUnsent?(): PcmFrame[]
  takeFinal?(): SttText | undefined
  start(): Promise<void>
  push(frame: PcmFrame): void
  /** Fresh connection with a reset recovery budget (§9 retry entry points). */
  restart(): Promise<void>
  stop(): Promise<void>
  /** Frames dropped since start: connecting-queue cap, or stalled uplink (buffered audio over budget). */
  readonly droppedFrames: number
}
