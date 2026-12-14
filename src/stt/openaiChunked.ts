import type { SttSettings } from '../config'
import type { SttEngine, SttHandlers } from './types'

/**
 * OpenAI-compatible `${baseUrl}/audio/transcriptions` with silence-chunked WAV uploads.
 * No partials (only finals). At most one request in flight; if chunks pile up beyond a small
 * cap, the oldest are dropped and a status is shown (no unbounded queue, no retry storms).
 */
export function createOpenAiChunkedStt(_settings: SttSettings, _handlers: SttHandlers): SttEngine {
  throw new Error('not implemented')
}
