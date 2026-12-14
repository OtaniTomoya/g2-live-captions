import type { SttSettings } from '../config'
import type { SttEngine, SttHandlers } from './types'

/**
 * Deepgram streaming over WebSocket.
 *  - URL: `${baseUrl}/listen?model=&language=&encoding=linear16&sample_rate=16000&channels=1
 *          &interim_results=true&smart_format=true&endpointing=…`
 *  - Auth: browser cannot set headers, so subprotocols ['token', apiKey].
 *  - Sends KeepAlive while paused; CloseStream on stop.
 *  - Reconnects with capped exponential backoff; gives up (fatal status) on 401/400.
 *  - Audio pushed while disconnected is dropped, not buffered (captions are live).
 */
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
