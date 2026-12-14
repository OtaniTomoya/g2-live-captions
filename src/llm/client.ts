import OpenAI from 'openai'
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
 * Streams one answer from an OpenAI-compatible endpoint using the official `openai` SDK
 * (no hand-written SSE parsing or request bodies).
 *  - apiStyle 'chat'      → client.chat.completions.create({ stream: true, ... })
 *  - apiStyle 'responses' → client.responses.stream({ ... })
 * Client options: baseURL = settings.endpoint.baseUrl (canonical), apiKey = credentialFor(...),
 * dangerouslyAllowBrowser: true (key lives only on the user's own phone), maxRetries: 0
 * (cost control), timeout (hard cap). `signal` aborts.
 */
export function streamAnswer(
  _settings: LlmSettings,
  _req: LlmRequest,
  _handlers: LlmStreamHandlers,
  _signal: AbortSignal,
): Promise<void> {
  void OpenAI
  throw new Error('not implemented')
}
