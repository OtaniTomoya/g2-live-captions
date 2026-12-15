import type { DeepgramClient } from '@deepgram/sdk'
import type { SdkTarget } from '../../src/stt/deepgram'

/**
 * Minimal stand-in for the SDK's listen.v1 socket, reproducing the parts of its behaviour the
 * engine depends on (see node_modules/@deepgram/sdk core/websocket/ws.mjs):
 *  - server/network close: `shouldReconnect` is consulted, then `close` listeners run;
 *  - error path (handshake failure/timeout): a synthetic close(1000) then `error`, and
 *    `shouldReconnect` is NOT consulted;
 *  - abortSignal stops everything.
 */
type Handlers = {
  open?: () => void
  message?: (m: unknown) => void
  close?: (e: { code: number; reason?: string }) => void
  error?: (e: Error & { statusCode?: number }) => void
}

export class FakeSocket {
  readyState = 3
  handlers: Handlers = {}
  sent: Uint8Array[] = []
  json: unknown[] = []
  connectCalls = 0
  closed = false
  reconnects = 0
  /** Stand-in for the SDK's ReconnectingWebSocket (`socket.socket`): backpressure + reconnect. */
  readonly socket = {
    bufferedAmount: 0,
    /** Like ws.mjs reconnect(): _disconnect emits a synthetic close (no shouldReconnect), then reconnects. */
    reconnect: () => {
      this.reconnects++
      this.readyState = 0
      this.socket.bufferedAmount = 0
      this.handlers.close?.({ code: 1000 })
    },
  }

  constructor(
    readonly args: Record<string, unknown> & {
      shouldReconnect?: (e: { code: number; reason?: string }) => boolean
      abortSignal?: AbortSignal
    },
  ) {}

  get aborted(): boolean {
    return this.args.abortSignal?.aborted === true
  }

  on<K extends keyof Handlers>(event: K, cb: Handlers[K]): void {
    this.handlers[event] = cb
  }
  connect(): this {
    this.connectCalls++
    return this
  }
  /** When true, sent bytes stay in bufferedAmount (stalled uplink). */
  stalled = false
  sendMedia(b: Uint8Array): void {
    if (this.readyState !== 1) throw new Error('Socket is not open.')
    this.sent.push(new Uint8Array(b))
    if (this.stalled) this.socket.bufferedAmount += b.byteLength
  }
  sendKeepAlive(m: unknown): void {
    if (this.readyState !== 1) throw new Error('Socket is not open.')
    this.json.push(m)
  }
  sendCloseStream(m: unknown): void {
    if (this.readyState !== 1) throw new Error('Socket is not open.')
    this.json.push(m)
  }
  close(): void {
    this.closed = true
    this.readyState = 3
    this.handlers.close?.({ code: 1000 })
  }

  // --- test drivers ---
  open(): void {
    if (this.aborted || this.closed) throw new Error('fake: open after abort/close')
    this.readyState = 1
    this.handlers.open?.()
  }
  /** Server/network close. Returns whether the SDK would reconnect. */
  serverClose(code = 1006, reason = ''): boolean {
    this.readyState = 3
    const again = this.args.shouldReconnect ? this.args.shouldReconnect({ code, reason }) : code !== 1000
    this.handlers.close?.({ code, reason })
    return again && !this.aborted
  }
  /** Handshake failure / timeout. Returns whether the SDK would retry (only abort stops it). */
  errorFail(statusCode?: number, message = 'fail'): boolean {
    this.readyState = 3
    this.handlers.close?.({ code: 1000 })
    const e = Object.assign(new Error(message), statusCode === undefined ? {} : { statusCode })
    this.handlers.error?.(e)
    return !this.aborted
  }
  message(m: unknown): void {
    this.handlers.message?.(m)
  }
  results(
    text: string,
    o: { final?: boolean; speechFinal?: boolean; start?: number; duration?: number; words?: unknown[] } = {},
  ): void {
    this.message({
      type: 'Results',
      channel_index: [0],
      start: o.start ?? 0,
      duration: o.duration ?? 1,
      is_final: o.final ?? false,
      speech_final: o.speechFinal ?? false,
      channel: { alternatives: [{ transcript: text, confidence: 0.9, words: o.words ?? [] }] },
      metadata: {},
    })
  }
}

export interface FakeSdk {
  factory: (t: SdkTarget) => DeepgramClient
  targets: SdkTarget[]
  sockets: FakeSocket[]
  readonly last: FakeSocket
  failConnect: boolean
}

export function fakeSdk(): FakeSdk {
  const sdk: FakeSdk = {
    targets: [],
    sockets: [],
    failConnect: false,
    get last() {
      const s = sdk.sockets[sdk.sockets.length - 1]
      if (!s) throw new Error('no socket')
      return s
    },
    factory: (t) => {
      sdk.targets.push(t)
      return {
        listen: {
          v1: {
            connect: async (args: FakeSocket['args']) => {
              if (sdk.failConnect) throw new Error('refused')
              const s = new FakeSocket(args)
              sdk.sockets.push(s)
              return s
            },
          },
        },
      } as unknown as DeepgramClient
    },
  }
  return sdk
}
