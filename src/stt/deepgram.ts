import { DeepgramClient } from '@deepgram/sdk'
import type { SttSettings } from '../config'
import type { SttEngine, SttHandlers } from './types'

/**
 * Deepgram live transcription via the official SDK (@deepgram/sdk, listen.v1).
 *
 * We do NOT hand-roll the WebSocket, URL building, message parsing, keepalive or reconnect:
 * the SDK provides all of them. This module only maps settings → connect options and SDK
 * events → SttHandlers.
 *
 * Reconnect budget: browser WebSockets hide handshake 401/400 (opaque close 1006), so we rely
 * on the SDK's finite `reconnectAttempts` instead of HTTP status. When the SDK gives up
 * (final close), report a persistent fatal status and stay stopped until start() is called
 * again (long press, settings save, or resume).
 *
 * The API key comes only from credentialFor(settings.endpoint); the SDK's baseUrl is set from
 * the same canonical endpoint, so the key cannot go to another host.
 */
export const RECONNECT_BUDGET = { reconnectAttempts: 5, connectionTimeoutInSeconds: 10 } as const

export function createDeepgramStt(_settings: SttSettings, _handlers: SttHandlers): SttEngine {
  void DeepgramClient
  throw new Error('not implemented')
}
