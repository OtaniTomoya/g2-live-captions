import type {
  DurableObjectNamespace,
  WebSocketPair as Pair,
  RateLimit,
  WebSocket as Socket,
  SubtleCrypto as WorkerCrypto,
} from '@cloudflare/workers-types'
import { phoneInput, presenterInput, presenterKey, type RelayOutput } from '../../src/slide-protocol'

declare const WebSocketPair: typeof Pair
export interface Env {
  APP_ORIGIN: string
  SERVICE_ORIGIN: string
  EXTENSION_ORIGIN: string
  SLIDE_KEY: string
  SLIDES: DurableObjectNamespace
  RATE: RateLimit
}
function https(s: string) {
  return s.startsWith('https://') && new URL(s).origin === s
}
const deny = (status = 403) => new Response(null, { status, headers: { 'Cache-Control': 'no-store' } })
export default {
  async fetch(req: Request, env: Env) {
    try {
      const h = req.headers
      const origin = h.get('Origin')
      const ip = h.get('CF-Connecting-IP')
      if (
        !https(env.SERVICE_ORIGIN) ||
        !https(env.APP_ORIGIN) ||
        env.APP_ORIGIN === env.SERVICE_ORIGIN ||
        !/^chrome-extension:\/\/[a-p]{32}$/.test(env.EXTENSION_ORIGIN) ||
        !presenterKey.safeParse(env.SLIDE_KEY).success ||
        req.url !== env.SERVICE_ORIGIN + '/slides' ||
        req.method !== 'GET' ||
        h.get('Upgrade')?.toLowerCase() !== 'websocket' ||
        h.has('Cookie') ||
        h.has('Authorization') ||
        h.has('Sec-WebSocket-Protocol') ||
        !ip ||
        (origin !== env.EXTENSION_ORIGIN && origin !== env.APP_ORIGIN)
      )
        return deny()
      if (!(await env.RATE.limit({ key: ip })).success || !(await env.RATE.limit({ key: 'global' })).success)
        return deny(429)
      return (await env.SLIDES.getByName('owner').fetch(req.url, {
        headers: { Upgrade: 'websocket', Origin: origin },
      })) as unknown as Response
    } catch {
      return deny(503)
    }
  },
}

function digits(length: number) {
  const values = crypto.getRandomValues(new Uint8Array(32))
  let result = ''
  for (const value of values) {
    if (value < 250) result += String(value % 10)
    if (result.length === length) return result
  }
  throw new Error()
}
function equal(a: string, b: string) {
  const enc = new TextEncoder()
  return (crypto.subtle as unknown as WorkerCrypto).timingSafeEqual(enc.encode(a), enc.encode(b))
}
type Peer = { ws: Socket; expires: number; window: number; count: number }
type Session = {
  host: Peer
  phone?: Peer
  code: string
  compare?: string
  tries: number
  ready: boolean
  end: number
  page: number
  total: number
  revision: number
  ack: number
  pendingUntil: number
}

export class SlideRelay {
  private readonly peers = new Set<Peer>()
  private current: Session | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  constructor(
    _state: unknown,
    private readonly env: Env,
  ) {}
  fetch(req: Request) {
    this.expire()
    const host = req.headers.get('Origin') === this.env.EXTENSION_ORIGIN
    const offer = this.current
    if (this.peers.size >= 8 || (host ? !!offer : !offer?.code)) return deny()
    const { 0: client, 1: ws } = new WebSocketPair()
    const now = Date.now()
    const peer = { ws, expires: now + 5000, window: now, count: 0 }
    ws.accept()
    this.peers.add(peer)
    const close = () => this.drop(peer)
    ws.addEventListener('close', close)
    ws.addEventListener('error', close)
    ws.addEventListener('message', (event) => {
      this.expire()
      if (!this.peers.has(peer)) return
      try {
        const t = Date.now()
        if (t - peer.window >= 1000) {
          peer.window = t
          peer.count = 0
        }
        if (++peer.count > 10 || typeof event.data !== 'string' || event.data.length > 16384) return close()
        const data: unknown = JSON.parse(event.data)
        peer.expires = t + 45000
        if (host) this.present(peer, presenterInput.parse(data), t)
        else if (offer && this.current === offer) this.receive(offer, peer, phoneInput.parse(data), t)
        else close()
      } catch {
        close()
      }
      this.schedule()
    })
    this.schedule()
    return new Response(null, { status: 101, webSocket: client } as ResponseInit)
  }
  private send(peer: Peer, data: RelayOutput) {
    if (peer.ws.readyState !== 1) throw new Error()
    peer.ws.send(JSON.stringify(data))
  }
  private present(peer: Peer, data: ReturnType<typeof presenterInput.parse>, now: number) {
    const s = this.current
    if (!s) {
      if (data.type !== 'start' || !equal(data.key, this.env.SLIDE_KEY)) return this.drop(peer)
      const code = digits(8)
      this.current = {
        host: peer,
        code,
        tries: 0,
        ready: false,
        end: now + 60000,
        page: 0,
        total: 0,
        revision: 0,
        ack: 0,
        pendingUntil: 0,
      }
      this.send(peer, { type: 'offer', code })
      return
    }
    if (s.host !== peer) return this.drop(peer)
    if (data.type === 'ping') return this.send(peer, { type: 'pong' })
    if (data.type === 'check') {
      if (!s.ready || !s.phone || data.id !== s.ack + 1 || s.pendingUntil <= now) return this.drop(peer)
      return this.send(peer, { type: 'permit', id: data.id, remaining: Math.min(s.pendingUntil, s.end) - now })
    }
    if (!s.phone) return this.drop(peer)
    if (!s.ready && data.type === 'approve' && s.compare === data.compare) {
      s.ready = true
      s.end = now + 14400000
      delete s.compare
      this.send(s.phone, { type: 'ready' })
      this.send(peer, { type: 'ready' })
      return
    }
    if (
      !s.ready ||
      data.type !== 'observe' ||
      data.revision !== s.revision + 1 ||
      (s.total && s.total !== data.total) ||
      (data.ack !== s.ack && !(s.pendingUntil && data.ack === s.ack + 1))
    )
      return this.drop(peer)
    if (data.ack !== s.ack) s.pendingUntil = 0
    s.ack = data.ack
    s.page = data.page
    s.total = data.total
    s.revision = data.revision
    this.send(s.phone, data)
  }
  private receive(s: Session, peer: Peer, data: ReturnType<typeof phoneInput.parse>, now: number) {
    if (!s.phone) {
      if (data.type !== 'join' || !equal(data.code, s.code)) {
        if (++s.tries >= 5) this.drop(s.host)
        return this.drop(peer)
      }
      s.phone = peer
      s.code = ''
      const compare = digits(6)
      s.compare = compare
      this.send(s.host, { type: 'verify', compare })
      this.send(peer, { type: 'verify', compare })
      return
    }
    if (peer !== s.phone) return this.drop(peer)
    if (data.type === 'ping') return this.send(peer, { type: 'pong' })
    if (
      !s.ready ||
      data.type !== 'move' ||
      s.pendingUntil ||
      s.page !== data.page ||
      s.revision !== data.revision ||
      data.page + data.delta < 1 ||
      data.page + data.delta > s.total
    )
      return this.drop(peer)
    s.pendingUntil = now + 5000
    this.send(s.host, { ...data, id: s.ack + 1 })
  }
  private drop(peer: Peer) {
    const s = this.current
    if (s && (s.host === peer || s.phone === peer)) {
      this.current = undefined
      for (const p of this.peers) this.drop(p)
      return
    }
    if (!this.peers.delete(peer)) return
    try {
      peer.ws.close(4000)
    } catch {}
    if (!this.peers.size) clearTimeout(this.timer)
  }
  private expire() {
    const now = Date.now()
    const s = this.current
    if (s && (s.end <= now || (s.pendingUntil && s.pendingUntil <= now))) this.drop(s.host)
    for (const p of this.peers) if (p.expires <= now) this.drop(p)
  }
  private schedule() {
    clearTimeout(this.timer)
    if (!this.peers.size) return
    const s = this.current
    const deadline = Math.min(
      ...Array.from(this.peers, (p) => p.expires),
      s?.end ?? Infinity,
      s?.pendingUntil || Infinity,
    )
    this.timer = setTimeout(
      () => {
        this.expire()
        this.schedule()
      },
      Math.max(1, deadline - Date.now()),
    )
  }
}
