import type {
  DurableObjectNamespace,
  DurableObjectState,
  RateLimit,
  SubtleCrypto as WorkerCrypto,
} from '@cloudflare/workers-types'
import { JPG } from 'image-size/types/jpg'
import { View } from 'image-size/types/view'
import { z } from 'zod'
import { boundedBytes } from '../form'

export interface Env {
  APP_ORIGIN: string
  SERVICE_ORIGIN: string
  PHOTO_KEY: string
  PHOTOS: DurableObjectNamespace
  RATE: RateLimit
}
const writeKey = z
  .string()
  .regex(/^g2pw_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/)
  .refine((s) => new Set(s.slice(5)).size >= 8)
const receiptKey = z.string().regex(/^g2pr_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/)
const https = (s: string) => s.startsWith('https://') && new URL(s).origin === s
const digest = (s: string) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
const equal = (a: ArrayBuffer, b: ArrayBuffer) => (crypto.subtle as unknown as WorkerCrypto).timingSafeEqual(a, b)
const ttl = 300000
// image-size stops at dimensions. Require a self-contained Shortcuts JPEG
// through the first scan before reserving the only slot. Pixel decode stays on the phone.
function hasScan(view: View) {
  let frame = false
  let quantization = false
  let huffman = false
  for (let offset = 2; offset + 4 < view.byteLength - 2; ) {
    const marker = view.u16be(offset)
    const size = view.u16be(offset + 2)
    offset += 2
    if (marker < 0xff01 || size < 2 || offset + size >= view.byteLength - 2) return false
    if (marker === 0xffdb) quantization = size >= 67
    if (marker === 0xffc4) huffman = size >= 20
    if (marker >= 0xffc0 && marker <= 0xffc2) frame = size >= 11 && size === 8 + 3 * view.u8(offset + 7)
    if (marker === 0xffda) {
      const start = offset + size
      const encoded = view.u8(start) !== 0xff || view.u8(start + 1) === 0
      return frame && quantization && huffman && size >= 8 && size === 6 + 2 * view.u8(offset + 2) && encoded
    }
    offset += size
  }
  return false
}
async function jpeg(stream: ReadableStream<Uint8Array>) {
  const bytes = await boundedBytes(stream, 1048576)
  const view = View.from(bytes)
  if (bytes.at(-2) !== 255 || bytes.at(-1) !== 217 || !JPG.validate(view) || !hasScan(view)) throw Error()
  const { width, height } = JPG.calculate(view)
  if (!(width > 0 && height > 0 && width <= 8192 && height <= 8192 && width * height <= 24000000)) throw Error()
  return bytes
}

export default {
  async fetch(req: Request, env: Env) {
    const headers = new Headers({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      Vary: 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers',
    })
    const empty = (status: number) => {
      if (status === 429) headers.set('Retry-After', '60')
      return new Response(null, { headers, status })
    }
    try {
      const h = req.headers
      const ip = h.get('CF-Connecting-IP')
      const method = req.method
      const post = method === 'POST'
      if (
        !https(env.SERVICE_ORIGIN) ||
        !https(env.APP_ORIGIN) ||
        env.SERVICE_ORIGIN === env.APP_ORIGIN ||
        req.url !== env.SERVICE_ORIGIN + '/photo' ||
        !writeKey.safeParse(env.PHOTO_KEY).success ||
        h.has('Cookie') ||
        h.has('Authorization') ||
        h.has('Upgrade') ||
        !ip
      )
        return empty(403)
      if (post) {
        if (h.has('Origin') || h.has('x-photo-receipt')) return empty(403)
      } else {
        if (h.get('Origin') !== env.APP_ORIGIN || h.has('x-photo-write') || req.body) return empty(403)
        headers.set('Access-Control-Allow-Origin', env.APP_ORIGIN)
        if (method === 'OPTIONS') {
          if (
            !['GET', 'DELETE'].includes(h.get('Access-Control-Request-Method') ?? '') ||
            h.get('Access-Control-Request-Headers')?.toLowerCase() !== 'x-photo-receipt'
          )
            return empty(403)
          headers.set('Access-Control-Allow-Methods', 'GET, DELETE')
          headers.set('Access-Control-Allow-Headers', 'x-photo-receipt')
          return empty(204)
        }
        if (method !== 'GET' && method !== 'DELETE') return empty(405)
      }
      if (!(await env.RATE.limit({ key: ip })).success) return empty(429)
      let receipt: string
      let payload: Uint8Array<ArrayBuffer> | undefined
      if (post) {
        if (!equal(await digest(h.get('x-photo-write') ?? ''), await digest(env.PHOTO_KEY))) return empty(403)
        if (!(await env.RATE.limit({ key: 'uploads' })).success) return empty(429)
        if (!req.body || h.has('Content-Encoding') || h.get('Content-Type')?.toLowerCase() !== 'image/jpeg')
          return empty(415)
        const data = await jpeg(req.body).catch(() => null)
        if (!data) return empty(400)
        const raw = crypto.getRandomValues(new Uint8Array(32))
        receipt =
          'g2pr_' +
          btoa(String.fromCharCode(...raw))
            .replaceAll('+', '-')
            .replaceAll('/', '_')
            .slice(0, -1)
        const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt'])
        const iv = crypto.getRandomValues(new Uint8Array(12))
        const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data)
        payload = new Uint8Array(iv.length + encrypted.byteLength)
        payload.set(iv)
        payload.set(new Uint8Array(encrypted), iv.length)
      } else {
        receipt = h.get('x-photo-receipt') ?? ''
        if (!receiptKey.safeParse(receipt).success) return empty(403)
      }
      const proof = btoa(String.fromCharCode(...new Uint8Array(await digest(receipt))))
      const result = await env.PHOTOS.getByName('owner').fetch('https://internal.invalid/', {
        method,
        headers: { proof },
        ...(payload && { body: payload }),
      })
      if (!result.ok || method === 'DELETE') return empty(result.status)
      headers.set('Content-Type', post ? 'text/plain; charset=utf-8' : 'application/octet-stream')
      return new Response(post ? receipt : await result.arrayBuffer(), { headers, status: result.status })
    } catch {
      return empty(503)
    }
  },
}

export class PhotoInbox {
  constructor(private ctx: DurableObjectState) {
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS accepted(at INTEGER NOT NULL)')
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS photo(id INTEGER PRIMARY KEY CHECK(id=1), proof BLOB NOT NULL, sealed BLOB NOT NULL, issued INTEGER NOT NULL, expires INTEGER NOT NULL)',
    )
  }
  private active(now: number) {
    const sql = this.ctx.storage.sql
    sql.exec('DELETE FROM accepted WHERE at<=?', now - 60000)
    sql.exec('DELETE FROM photo WHERE issued>? OR expires<=?', now, now)
    return sql.exec<{ proof: ArrayBuffer; expires: number }>('SELECT proof,expires FROM photo').toArray()[0]
  }
  async alarm() {
    const row = this.active(Date.now())
    if (row) await this.ctx.storage.setAlarm(row.expires)
  }
  async fetch(req: Request) {
    const storage = this.ctx.storage
    const proof = Uint8Array.from(atob(req.headers.get('proof')!), (c) => c.charCodeAt(0)).buffer
    const upload = req.method === 'POST' ? await req.arrayBuffer() : null
    return this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now()
      const row = this.active(now)
      if (upload) {
        if (row) return new Response(null, { status: 409 })
        if (storage.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM accepted').one().n >= 6)
          return new Response(null, { status: 429 })
        const expires = now + ttl
        await storage.setAlarm(expires)
        storage.transactionSync(() => {
          storage.sql.exec('INSERT INTO accepted VALUES(?)', now)
          storage.sql.exec('INSERT INTO photo VALUES(1,?,?,?,?)', proof, upload, now, expires)
        })
        return new Response(null, { status: 201 })
      }
      if (!row || !equal(row.proof, proof)) return new Response(null, { status: 404 })
      if (req.method === 'DELETE') {
        storage.sql.exec('DELETE FROM photo')
        return new Response(null, { status: 204 })
      }
      return new Response(storage.sql.exec<{ sealed: ArrayBuffer }>('SELECT sealed FROM photo').one().sealed)
    })
  }
}
