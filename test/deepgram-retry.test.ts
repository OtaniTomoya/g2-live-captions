import type { DeepgramClient } from '@deepgram/sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// The SDK's real reconnect logic and listen.v1 socket (not in its exports map, so by file path);
// only the platform WebSocket below is fake, built the way createWebSocketConnection builds it.
import { V1Socket } from '../node_modules/@deepgram/sdk/dist/esm/api/resources/listen/resources/v1/client/Socket.mjs'
import { ReconnectingWebSocket } from '../node_modules/@deepgram/sdk/dist/esm/core/websocket/ws.mjs'
import { editRecordEndpoint, newSttRecord } from '../src/config'
import { createDeepgramStt } from '../src/stt/deepgram'
import type { SttEvent } from '../src/stt/types'

type Listener = (e: unknown) => void

class FakeWs {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static all: FakeWs[] = []
  readonly CONNECTING = 0
  readonly OPEN = 1
  readonly CLOSING = 2
  readonly CLOSED = 3
  readyState = 0
  binaryType = 'blob'
  bufferedAmount = 0
  extensions = ''
  protocol = ''
  private listeners: Record<string, Listener[]> = {}
  constructor(readonly url: string) {
    FakeWs.all.push(this)
  }
  addEventListener(t: string, l: Listener): void {
    if (!this.listeners[t]) this.listeners[t] = []
    this.listeners[t].push(l)
  }
  removeEventListener(t: string, l: Listener): void {
    this.listeners[t] = (this.listeners[t] ?? []).filter((x) => x !== l)
  }
  send(): void {}
  close(): void {
    this.readyState = 3
  }
  private fire(t: string, e: unknown): void {
    for (const l of [...(this.listeners[t] ?? [])]) l(e)
  }
  // --- test drivers ---
  open(): void {
    this.readyState = 1
    this.fire('open', { type: 'open' })
  }
  message(m: unknown): void {
    this.fire('message', { type: 'message', data: JSON.stringify(m) })
  }
  serverClose(code: number): void {
    this.readyState = 3
    this.fire('close', { type: 'close', code, reason: '', wasClean: false })
  }
}

interface ConnectArgs {
  reconnectAttempts?: number
  connectionTimeoutInSeconds?: number
  abortSignal?: AbortSignal
  shouldReconnect?: (e: unknown) => boolean
}

const realSdkFactory = () =>
  ({
    listen: {
      v1: {
        connect: async (a: ConnectArgs) =>
          new V1Socket({
            socket: new ReconnectingWebSocket({
              url: 'wss://stt.test/v1/listen',
              protocols: [],
              options: {
                WebSocket: FakeWs,
                maxRetries: a.reconnectAttempts ?? 30,
                startClosed: true,
                connectionTimeout: (a.connectionTimeoutInSeconds ?? 10) * 1000,
                shouldReconnect: a.shouldReconnect ?? (() => true),
              },
              ...(a.abortSignal ? { abortSignal: a.abortSignal } : {}),
            }),
          }),
      },
    },
  }) as unknown as DeepgramClient

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(1_700_000_000_000)
  FakeWs.all = []
})
afterEach(() => {
  vi.useRealTimers()
})

describe('SDK retry counter vs app budget (SPEC §9)', () => {
  it('keeps reconnecting while each short (< 5 s) stream gives Results; never gaveUp', async () => {
    const rec = editRecordEndpoint(newSttRecord('deepgram', 'r'), 'wss://api.deepgram.com/v1', 'test-key-0000')
    const events: SttEvent[] = []
    const engine = createDeepgramStt(rec, (e) => events.push(e), realSdkFactory)
    await engine.start()
    const CYCLES = 80
    for (let i = 0; i < CYCLES; i++) {
      // SDK backoff grows to its 10 s cap; wait for its next socket.
      for (let t = 0; FakeWs.all.length <= i && t < 20; t++) await vi.advanceTimersByTimeAsync(1000)
      const ws = FakeWs.all[i]
      expect(ws, `SDK stopped reconnecting at cycle ${i}`).toBeDefined()
      ws?.open()
      ws?.message({
        type: 'Results',
        channel_index: [0],
        start: 0,
        duration: 1,
        is_final: true,
        speech_final: true,
        channel: { alternatives: [{ transcript: 'はい', confidence: 0.9, words: [] }] },
        metadata: {},
      })
      await vi.advanceTimersByTimeAsync(2000)
      ws?.serverClose(1011)
    }
    const kinds = events.filter((e) => e.type === 'status').map((e) => (e as { status: { kind: string } }).status.kind)
    expect(kinds).not.toContain('gaveUp')
    expect(events.filter((e) => e.type === 'final')).toHaveLength(CYCLES)
    await engine.stop()
  })

  it('with no SDK cap the app budget still stops it: 5 Results-less cycles → gaveUp, no more sockets', async () => {
    const rec = editRecordEndpoint(newSttRecord('deepgram', 'r'), 'wss://api.deepgram.com/v1', 'test-key-0000')
    const events: SttEvent[] = []
    const engine = createDeepgramStt(rec, (e) => events.push(e), realSdkFactory)
    await engine.start()
    for (let i = 0; i < 5; i++) {
      for (let t = 0; FakeWs.all.length <= i && t < 20; t++) await vi.advanceTimersByTimeAsync(1000)
      FakeWs.all[i]?.open()
      await vi.advanceTimersByTimeAsync(1000)
      FakeWs.all[i]?.serverClose(1011)
    }
    const kinds = events.filter((e) => e.type === 'status').map((e) => (e as { status: { kind: string } }).status.kind)
    expect(kinds.at(-1)).toBe('gaveUp')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(FakeWs.all).toHaveLength(5)
  })
})
