import type { SttSettings } from '../config'

export type SttStatus =
  | { readonly kind: 'idle' }
  | { readonly kind: 'connecting' }
  | { readonly kind: 'listening' }
  | { readonly kind: 'reconnecting'; readonly attempt: number }
  /** `reason` is short, user-facing, and must never contain a key or URL. */
  | { readonly kind: 'error'; readonly reason: string; readonly fatal: boolean }

export interface SttHandlers {
  /** Unstable text for the current utterance; replaces the previous partial. */
  onPartial(text: string): void
  /** Stable text; the current partial is cleared. */
  onFinal(text: string): void
  onStatus(status: SttStatus): void
}

/**
 * One speech-to-text session. Lifecycle: start() → push()* → stop().
 * start() may be called again after stop() (e.g. on resume). push() before start() or after
 * stop() is dropped, never queued without bound.
 */
export interface SttEngine {
  start(): Promise<void>
  push(pcm: Int16Array): void
  stop(): Promise<void>
}

export type SttFactory = (settings: SttSettings, handlers: SttHandlers) => SttEngine
