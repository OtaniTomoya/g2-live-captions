import type { RecipientContext, SenderContext } from '@hpke/core'
import { createMachine, getInitialSnapshot, getNextSnapshot } from 'xstate'
import { openImage, receiver, recipient, sealImage, sender } from './browser-image'
import { control, maxImageFrame, relayOutput } from './browser-protocol'

export type ChannelStatus =
  | { kind: 'offer'; code: string }
  | { kind: 'verify'; compare: string }
  | { kind: 'waiting' | 'busy' }
  | { kind: 'ready'; received: number }
  | { kind: 'ended'; uncertain: boolean }
type Role =
  | { kind: 'browser'; key: string }
  | { kind: 'phone'; code: string; accept: (image: ArrayBuffer, signal: AbortSignal) => Promise<boolean> }

const flow = createMachine({
  initial: 'opening',
  states: {
    opening: { on: { start: 'request', join: 'generating' } },
    request: { on: { offer: 'offered' } },
    offered: { on: { recipient: 'exchange' } },
    generating: { on: { generated: 'joining' } },
    joining: { on: { enc: 'exchange' } },
    exchange: { on: { verify: 'checking' } },
    checking: { on: { approve: 'waiting' } },
    waiting: { on: { ready: 'ready' } },
    ready: { on: { send: 'sealing', receive: 'receiving' } },
    sealing: { on: { post: 'pending' } },
    pending: { on: { ack: 'ready' } },
    receiving: { on: { accepted: 'ready' } },
  },
})

export function browserChannel(
  ws: WebSocket,
  origin: string,
  role: Role,
  valid: () => boolean,
  update: (state: ChannelStatus) => void,
) {
  const lifetime = new AbortController()
  const browser = role.kind === 'browser'
  let key = role.kind === 'browser' ? role.key : ''
  let code = role.kind === 'phone' ? role.code : ''
  const accept = role.kind === 'phone' ? role.accept : undefined
  let pair: CryptoKeyPair | undefined, tx: SenderContext | undefined, rx: RecipientContext | undefined
  let compare = '',
    received = 0
  let awaitingReceipt = false
  let state = getInitialSnapshot(flow)
  const wall = Date.now(),
    mono = performance.now()
  const elapsed = () => Math.max(Date.now() - wall, performance.now() - mono)
  let deadline = 10000,
    end = Infinity,
    ping = Infinity,
    pong = Infinity
  let timer: ReturnType<typeof setTimeout> | undefined
  function close() {
    if (lifetime.signal.aborted) return
    const uncertain = awaitingReceipt
    clearTimeout(timer)
    key = code = compare = ''
    pair = tx = rx = undefined
    ws.removeEventListener('open', opened)
    ws.removeEventListener('message', message)
    ws.removeEventListener('close', close)
    ws.removeEventListener('error', close)
    if (typeof window !== 'undefined') window.removeEventListener('pagehide', close)
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', visibility)
    lifetime.abort()
    try {
      ws.close(1000)
    } catch {}
    try {
      if (valid()) update({ kind: 'ended', uncertain })
    } catch {}
  }
  function visibility() {
    if (document.hidden) close()
  }
  function current() {
    if (lifetime.signal.aborted) return false
    try {
      if (
        elapsed() < Math.min(deadline, end, pong) &&
        ws.readyState === 1 &&
        (typeof document === 'undefined' || !document.hidden) &&
        valid() &&
        !lifetime.signal.aborted
      )
        return true
    } catch {}
    close()
    return false
  }
  function schedule() {
    clearTimeout(timer)
    if (!lifetime.signal.aborted) timer = setTimeout(tick, Math.max(1, Math.min(deadline, end, ping, pong) - elapsed()))
  }
  function tick() {
    if (!current()) return
    if (elapsed() >= ping) {
      ping = Infinity
      pong = elapsed() + 10000
      post({ type: 'ping' })
    }
    schedule()
  }
  function advance(type: string) {
    if (!current() || !state.can({ type })) throw Error()
    state = getNextSnapshot(flow, state, { type })
  }
  function post(value: unknown) {
    try {
      if (!current()) return false
      ws.send(value instanceof ArrayBuffer ? value : JSON.stringify(control.parse(value)))
      return true
    } catch {
      close()
      return false
    }
  }
  function opened() {
    void begin().catch(close)
  }
  async function begin() {
    advance(browser ? 'start' : 'join')
    deadline = elapsed() + 5000
    ping = elapsed() + 15000
    schedule()
    if (browser) {
      post({ type: 'start', key })
      key = ''
    } else {
      const result = await recipient()
      advance('generated')
      pair = result.pair
      deadline = elapsed() + 60000
      schedule()
      post({ type: 'join', code, publicKey: result.publicKey })
    }
  }
  function message(event: MessageEvent) {
    void handle(event.data).catch(close)
  }
  async function handle(raw: unknown) {
    if (!current()) return
    if (raw instanceof ArrayBuffer) {
      if (!rx || !accept) throw Error()
      advance('receive')
      deadline = elapsed() + 60000
      schedule()
      update({ kind: 'busy' })
      if (!current()) return
      const image = await openImage(rx, received + 1, raw)
      if (!current() || !(await accept(image, lifetime.signal))) throw Error()
      advance('accepted')
      if (!post({ type: 'ack', id: ++received })) return
      deadline = Infinity
      update({ kind: 'ready', received })
    } else {
      if (typeof raw !== 'string' || raw.length > 512) throw Error()
      const data = relayOutput.parse(JSON.parse(raw))
      if (data.type === 'pong') {
        if (pong === Infinity) throw Error()
        ping = pong + 5000
        pong = Infinity
      } else {
        if (data.type === 'ack' && data.id !== received + 1) throw Error()
        advance(data.type)
        switch (data.type) {
          case 'offer':
            code = data.code
            deadline = elapsed() + 60000
            update({ kind: 'offer', code })
            break
          case 'recipient': {
            deadline = elapsed() + 60000
            schedule()
            const result = await sender(origin, code, data.publicKey)
            advance('verify')
            tx = result.context
            compare = result.compare
            if (!post({ type: 'enc', enc: result.enc })) return
            code = ''
            update({ kind: 'verify', compare })
            break
          }
          case 'enc': {
            if (!pair) throw Error()
            const result = await receiver(origin, code, pair, data.enc)
            advance('verify')
            pair = undefined
            code = ''
            rx = result.context
            compare = result.compare
            update({ kind: 'verify', compare })
            break
          }
          case 'ready':
            end = elapsed() + 14400000
            deadline = Infinity
            update({ kind: 'ready', received })
            break
          case 'ack':
            awaitingReceipt = false
            received = data.id
            deadline = Infinity
            update({ kind: 'ready', received })
            break
        }
      }
    }
    schedule()
  }
  function approve(value: string) {
    try {
      if (!compare || compare !== value) throw Error()
      advance('approve')
      compare = ''
      if (post({ type: 'approve' })) update({ kind: 'waiting' })
    } catch {
      close()
    }
  }
  async function transfer(image: ArrayBuffer, allowed: () => Promise<boolean>) {
    if (!current() || !tx) throw Error()
    const frame = await sealImage(tx, received + 1, image)
    if (!current() || !(await allowed())) throw Error()
    if (!post(frame)) return
    awaitingReceipt = true
    advance('post')
    deadline = elapsed() + 60000
    schedule()
  }
  function send(image: ArrayBuffer, allowed: () => Promise<boolean>) {
    if (!tx || !state.matches('ready') || !current()) return false
    try {
      if (image.byteLength > maxImageFrame - 20) throw Error()
      advance('send')
      deadline = elapsed() + 10000
      schedule()
      const copy = image.slice(0)
      update({ kind: 'busy' })
      void transfer(copy, allowed).catch(close)
      return true
    } catch {
      close()
      return false
    }
  }
  try {
    if (
      !origin.startsWith('https://') ||
      new URL(origin).origin !== origin ||
      ws.url !== origin.replace(/^https:/, 'wss:') + '/browser' ||
      ws.readyState > 1
    )
      throw Error()
    ws.binaryType = 'arraybuffer'
    ws.addEventListener('open', opened)
    ws.addEventListener('message', message)
    ws.addEventListener('close', close)
    ws.addEventListener('error', close)
    if (typeof window !== 'undefined') window.addEventListener('pagehide', close)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', visibility)
    schedule()
    if (ws.readyState === 1) opened()
  } catch {
    close()
  }
  return { approve, send, close }
}
