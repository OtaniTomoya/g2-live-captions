import type {
  DurableObjectNamespace,
  DurableObjectState,
  WebSocketPair as Pair,
  RateLimit,
  WebSocket as Socket,
  SubtleCrypto as WorkerCrypto,
} from '@cloudflare/workers-types'
import { browserKey, control, type RelayOutput } from '../../src/browser-protocol'

import { boundedText } from '../form'
import { configured, deliver, landing, type Mail } from './invite'

declare const WebSocketPair: typeof Pair
export interface Env extends Mail {
  APP_ORIGIN: string
  SERVICE_ORIGIN: string
  EXTENSION_ORIGIN: string
  BROWSER_KEY: string
  BROWSER: DurableObjectNamespace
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
        !browserKey.safeParse(env.BROWSER_KEY).success ||
        !ip ||
        h.has('Cookie') ||
        h.has('Authorization')
      )
        return deny()
      if (req.url === env.SERVICE_ORIGIN + '/invite') {
        if (!configured(env) || h.has('Upgrade')) return deny()
        if (req.method === 'GET') return landing()
        if (
          req.method !== 'POST' ||
          origin !== env.SERVICE_ORIGIN ||
          h.get('Content-Type') !== 'application/octet-stream' ||
          !req.body
        )
          return deny()
        if (!(await env.RATE.limit({ key: ip })).success || !(await env.RATE.limit({ key: 'global' })).success)
          return deny(429)
        const token = await boundedText(req.body, 64, true).catch(() => null)
        if (!token || !/^[a-f0-9]{64}$/.test(token)) return deny()
        return (await env.BROWSER.getByName('owner').fetch(req.url, {
          method: 'POST',
          body: token,
        })) as unknown as Response
      }
      if (
        req.url !== env.SERVICE_ORIGIN + '/browser' ||
        req.method !== 'GET' ||
        h.get('Upgrade')?.toLowerCase() !== 'websocket' ||
        h.has('Sec-WebSocket-Protocol') ||
        (origin !== env.EXTENSION_ORIGIN && origin !== env.APP_ORIGIN)
      )
        return deny()
      if (!(await env.RATE.limit({ key: ip })).success || !(await env.RATE.limit({ key: 'global' })).success)
        return deny(429)
      return (await env.BROWSER.getByName('owner').fetch(req.url, {
        headers: { Upgrade: 'websocket', Origin: origin },
      })) as unknown as Response
    } catch {
      return deny(503)
    }
  },
}

function equal(a: string, b: string) {
  const enc = new TextEncoder()
  return (crypto.subtle as unknown as WorkerCrypto).timingSafeEqual(enc.encode(a), enc.encode(b))
}
type Peer = { ws: Socket; expires: number; window: number; count: number }

import { createMachine, getInitialSnapshot, getNextSnapshot, type SnapshotFrom } from 'xstate'
import { alphabet, audioFrameBytes, audioReceiptMs, audioWindow, maxImageFrame } from '../../src/browser-protocol'

const flow = createMachine({
  initial: 'offer',
  states: {
    offer: { on: { join: 'recipient', mailStart: 'mail' } },
    mail: { on: { mailJoin: 'paired' } },
    paired: { on: { invite: 'sending' } },
    sending: { on: { sent: 'invited' } },
    invited: { on: { redeem: 'recipient' } },
    recipient: { on: { enc: 'compare' } },
    compare: { on: { browser: 'browser', phone: 'phone' } },
    browser: { on: { phone: 'ready' } },
    phone: { on: { browser: 'ready' } },
    ready: { on: { image: 'pending' } },
    pending: { on: { ack: 'ready' } },
  },
})
type Session = {
  host: Peer
  phone?: Peer
  token?: string
  publicKey?: string
  code: string
  tries: number
  end: number
  audioDeadlines?: number[]
  pendingUntil: number
  id: number
  state: SnapshotFrom<typeof flow>
}
function advance(s: Session, type: string) {
  const event = { type }
  if (!s.state.can(event)) throw Error()
  s.state = getNextSnapshot(flow, s.state, event)
}
export class BrowserRelay {
  private readonly peers = new Set<Peer>()
  private admissions: number[] = []
  private current: Session | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
  ) {
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS invitations(issued INTEGER)')
  }
  fetch(req: Request) {
    if (req.method === 'POST' && req.url === this.env.SERVICE_ORIGIN + '/invite') return this.redeem(req)
    this.expire()
    const host = req.headers.get('Origin') === this.env.EXTENSION_ORIGIN
    const offer = this.current
    if (this.peers.size >= 8 || (host ? !!offer : !offer?.code || !!offer.phone)) return deny()
    const now = Date.now()
    this.admissions = this.admissions.filter((time) => time > now - 60000)
    if (this.admissions.length >= 30) return deny(429)
    this.admissions.push(now)
    const { 0: client, 1: ws } = new WebSocketPair()
    const peer = { ws, expires: now + 5000, window: now, count: 0 }
    ws.binaryType = 'arraybuffer'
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
        const liveAudio =
          this.current?.audioDeadlines &&
          this.current.state.matches('ready') &&
          (peer === this.current.host || peer === this.current.phone)
        if (++peer.count > (liveAudio ? 60 : 10)) return close()
        peer.expires = t + 45000
        const s = this.current
        const raw = event.data
        if (typeof raw !== 'string') {
          if (
            !s ||
            peer !== s.host ||
            !s.phone ||
            !(raw instanceof ArrayBuffer) ||
            raw.byteLength < 21 ||
            raw.byteLength > maxImageFrame ||
            new DataView(raw).getUint32(0) !== s.id + 1
          )
            return close()
          if (s.audioDeadlines) {
            if (
              !s.state.matches('ready') ||
              raw.byteLength !== audioFrameBytes ||
              s.audioDeadlines.length >= audioWindow
            )
              return close()
            s.audioDeadlines.push(t + audioReceiptMs)
            s.pendingUntil = s.audioDeadlines[0]!
          } else {
            advance(s, 'image')
            s.pendingUntil = t + 60000
          }
          s.id++
          this.send(s.phone, raw)
        } else {
          if (raw.length > 512 || /[^ -~]/.test(raw)) return close()
          const data = control.parse(JSON.parse(raw))
          if (!s) {
            if (!host || (data.type !== 'start' && data.type !== 'mailStart') || !equal(data.key, this.env.BROWSER_KEY))
              return close()
            const code = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => alphabet[b & 31]).join('')
            this.current = {
              host: peer,
              code,
              tries: 0,
              end: t + 60000,
              ...(data.media === 'audio' ? { audioDeadlines: [] } : {}),
              pendingUntil: 0,
              id: 0,
              state: getInitialSnapshot(flow),
            }
            for (const waiting of this.peers) if (waiting !== peer) this.drop(waiting)
            if (data.type === 'mailStart') {
              if (!configured(this.env)) return close()
              advance(this.current, 'mailStart')
              this.send(peer, { type: 'mailOpen' })
            } else this.send(peer, { type: 'offer', code })
          } else if (!host && !s.phone && offer === s) {
            if ((data.type !== 'join' && data.type !== 'mailJoin') || (data.media === 'audio') !== !!s.audioDeadlines) {
              if (++s.tries >= 5) this.drop(s.host)
              return close()
            }
            if (s.state.matches('mail') && data.type === 'mailJoin') {
              advance(s, 'mailJoin')
              s.phone = peer
              s.publicKey = data.publicKey
              s.end = t + 60000
              this.send(s.host, { type: 'mailPair' })
              this.send(peer, { type: 'mailPair' })
            } else {
              if (!s.state.matches('offer') || data.type !== 'join' || !equal(data.code, s.code)) {
                if (++s.tries >= 5) this.drop(s.host)
                return close()
              }
              advance(s, 'join')
              s.phone = peer
              s.code = ''
              s.end = t + 60000
              this.send(s.host, { type: 'recipient', publicKey: data.publicKey })
            }
          } else if (peer !== s.host && peer !== s.phone) return close()
          else if (data.type === 'ping') this.send(peer, { type: 'pong' })
          else if (!s.phone) return close()
          else if (host && data.type === 'invite') void this.dispatch(s)
          else if (host && data.type === 'enc') {
            advance(s, 'enc')
            this.send(s.phone, data)
          } else if (data.type === 'approve') {
            advance(s, host ? 'browser' : 'phone')
            if (s.state.matches('ready')) {
              if (s.audioDeadlines) {
                for (const participant of [s.host, s.phone]) {
                  participant.window = t
                  participant.count = 0
                }
              }
              s.end = t + 14400000
              this.send(s.phone, { type: 'ready' })
              this.send(s.host, { type: 'ready' })
            }
          } else if (!host && data.type === 'ack' && s.audioDeadlines) {
            if (!s.audioDeadlines.length || data.id !== s.id - s.audioDeadlines.length + 1) return close()
            s.audioDeadlines.shift()
            s.pendingUntil = s.audioDeadlines[0] ?? 0
            this.send(s.host, data)
          } else if (!host && data.type === 'ack' && data.id === s.id) {
            advance(s, 'ack')
            s.pendingUntil = 0
            this.send(s.host, data)
          } else return close()
        }
      } catch {
        close()
      }
      this.schedule()
    })
    this.schedule()
    return new Response(null, { status: 101, webSocket: client } as ResponseInit)
  }
  async sendInvitation(token: string) {
    await deliver(this.env, token)
  }
  private async dispatch(s: Session) {
    try {
      advance(s, 'invite')
      const now = Date.now()
      s.end = now + 15000
      const sql = this.ctx.storage.sql
      sql.exec('DELETE FROM invitations WHERE issued<=?', now - 86400000)
      const { n, last } = sql
        .exec<{ n: number; last: number | null }>('SELECT count(*) AS n,max(issued) AS last FROM invitations')
        .one()
      if (n >= 10 || (last !== null && now - last < 60000)) throw Error()
      sql.exec('INSERT INTO invitations(issued) VALUES(?)', now)
      await this.ctx.storage.sync()
      this.expire()
      if (this.current !== s || !s.phone || s.host.ws.readyState !== 1 || s.phone.ws.readyState !== 1) throw Error()
      const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join(
        '',
      )
      await this.sendInvitation(token)
      this.expire()
      if (this.current !== s) return
      advance(s, 'sent')
      s.token = token
      s.end = Date.now() + 300000
      this.send(s.host, { type: 'mailSent' })
      this.send(s.phone, { type: 'mailSent' })
      this.schedule()
    } catch {
      if (this.current === s) this.drop(s.host)
    }
  }
  private async redeem(req: Request) {
    if (!req.body) return deny()
    const token = await boundedText(req.body, 64, true)
    this.expire()
    const s = this.current
    if (!s?.phone || !s.publicKey || !s.token || !/^[a-f0-9]{64}$/.test(token) || !equal(token, s.token)) return deny()
    try {
      if (s.host.ws.readyState !== 1 || s.phone.ws.readyState !== 1) throw Error()
      advance(s, 'redeem')
      const code = s.code
      const publicKey = s.publicKey
      s.code = ''
      delete s.token
      delete s.publicKey
      s.end = Date.now() + 60000
      this.send(s.phone, { type: 'mailApproved', code })
      this.send(s.host, { type: 'mailApproved', code })
      this.send(s.host, { type: 'recipient', publicKey })
      this.schedule()
      return deny(204)
    } catch {
      this.drop(s.host)
      return deny()
    }
  }
  private send(peer: Peer, data: RelayOutput | ArrayBuffer) {
    if (peer.ws.readyState !== 1) throw Error()
    peer.ws.send(data instanceof ArrayBuffer ? data : JSON.stringify(data))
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
