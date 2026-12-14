import type { LlmSettings } from '../config'

export interface LlmRequest {
  readonly instruction: string
  readonly transcript: string
}

export interface LlmStreamHandlers {
  onDelta(text: string): void
  onDone(fullText: string): void
  /** Short, user-facing, never contains a key or URL. */
  onError(reason: string): void
}

/**
 * Streams one answer from an OpenAI-compatible endpoint.
 *  - apiStyle 'chat'      → POST `${baseUrl}/chat/completions` (stream: true, SSE)
 *  - apiStyle 'responses' → POST `${baseUrl}/responses` (stream: true, SSE)
 * The key from `settings.endpoint` is sent only to `settings.endpoint.baseUrl`.
 * Hard timeout; `signal` aborts. Never retries automatically (cost control).
 */
export function streamAnswer(
  _settings: LlmSettings,
  _req: LlmRequest,
  _handlers: LlmStreamHandlers,
  _signal: AbortSignal,
): Promise<void> {
  throw new Error('not implemented')
}

/** Pure: request body for either API style. Exported for tests. */
export function buildRequestBody(_settings: LlmSettings, _req: LlmRequest): Record<string, unknown> {
  throw new Error('not implemented')
}

/** Pure: extracts text deltas from one SSE `data:` payload for the given API style. */
export function parseSseData(_style: LlmSettings['apiStyle'], _data: string): string | null {
  throw new Error('not implemented')
}
