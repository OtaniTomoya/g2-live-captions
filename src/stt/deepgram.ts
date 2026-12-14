import type { SttSettings } from '../config'
import type { SttEngine, SttHandlers } from './types'

/**
 * Deepgram streaming over WebSocket.
 *  - URL: `${baseUrl}/listen?model=&language=&encoding=linear16&sample_rate=16000&channels=1
 *          &interim_results=true&smart_format=true&endpointing=…`
 *  - Auth: browser cannot set headers, so subprotocols ['token', apiKey].
 *  - Sends KeepAlive while paused; CloseStream on stop.
 *  - Browser WebSockets hide the handshake status (401/400 surface as an opaque close, usually
 *    1006), so failures are NOT classified by HTTP status. Instead a finite budget applies:
 *    backoff 1/2/4/8/16 s, give up after RECONNECT_BUDGET.maxAttempts consecutive failures or
 *    maxElapsedMs, then report a persistent fatal status and stay stopped until start() is
 *    called again (long press, settings save, or resume). Receiving a Results message resets
 *    the failure count.
 *  - Audio pushed while disconnected is dropped, not buffered (captions are live).
 */
export const RECONNECT_BUDGET = {
  backoffMs: [1000, 2000, 4000, 8000, 16000],
  maxAttempts: 5,
  maxElapsedMs: 60_000,
} as const

/**
 * Pure: decides what to do after a connection failure. Exported for tests.
 * `attempt` is the number of consecutive failures so far (1 = first failure).
 */
export function nextReconnect(
  attempt: number,
  elapsedMs: number,
): { readonly kind: 'retry'; readonly delayMs: number } | { readonly kind: 'giveUp' } {
  const { backoffMs, maxAttempts, maxElapsedMs } = RECONNECT_BUDGET
  if (!Number.isFinite(attempt) || attempt < 1) attempt = 1
  if (attempt >= maxAttempts) return { kind: 'giveUp' }
  const delayMs = backoffMs[Math.min(attempt - 1, backoffMs.length - 1)] ?? 16000
  if (!Number.isFinite(elapsedMs) || elapsedMs + delayMs > maxElapsedMs) return { kind: 'giveUp' }
  return { kind: 'retry', delayMs }
}

export function createDeepgramStt(_settings: SttSettings, _handlers: SttHandlers): SttEngine {
  throw new Error('not implemented')
}

/** Pure: builds the listen URL. Must never include the API key. Exported for tests. */
export function buildDeepgramUrl(_settings: SttSettings): string {
  throw new Error('not implemented')
}

/** Pure: parses one server message into a transcript update (or null to ignore). */
export function parseDeepgramMessage(
  _data: string,
): { readonly text: string; readonly isFinal: boolean } | null {
  throw new Error('not implemented')
}
