import type {
  DurableObjectNamespace,
  DurableObjectState,
  RateLimit,
  SubtleCrypto as WorkerCrypto,
} from '@cloudflare/workers-types'
import { z } from 'zod'
import { textProblem } from '../../src/file-text'
import { SECRET_FORMATS } from '../../src/secret-formats'
import { boundedText } from '../form'

export interface Env {
  APP_ORIGIN: string
  SERVICE_ORIGIN: string
  SCRIPT_KEY: string
  SCRIPTS: DurableObjectNamespace
  RATE: RateLimit
}
const methods = ['GET', 'PUT', 'DELETE']
const allowed = ['x-license-key', 'content-type', 'if-match', 'if-none-match']
const key = z.string().regex(/^g2sc_[A-Za-z0-9_-]{43}$/)
const tag = z.string().regex(/^"[a-f0-9-]{36}"$/)
const origin = (value: string) => value.startsWith('https://') && new URL(value).origin === value
const digest = (s: string) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
export default {
  async fetch(req: Request, env: Env) {
    const headers = new Headers({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      Vary: 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers',
    })
    const empty = (status: number) => new Response(null, { status, headers })
    try {
      const h = req.headers
      const from = h.get('Origin')
      const method = req.method
      if (
        !origin(env.SERVICE_ORIGIN) ||
        !origin(env.APP_ORIGIN) ||
        env.SERVICE_ORIGIN === env.APP_ORIGIN ||
        req.url !== env.SERVICE_ORIGIN + '/agent/script' ||
        (from !== null && from !== env.APP_ORIGIN) ||
        h.has('Cookie') ||
        h.has('Authorization') ||
        !key.safeParse(env.SCRIPT_KEY).success
      )
        return empty(403)
      if (from) {
        headers.set('Access-Control-Allow-Origin', from)
        headers.set('Access-Control-Expose-Headers', 'ETag')
        if (method === 'OPTIONS') {
          const fields =
            h
              .get('Access-Control-Request-Headers')
              ?.toLowerCase()
              .split(',')
              .map((x) => x.trim()) ?? []
          if (
            !methods.includes(h.get('Access-Control-Request-Method') ?? '') ||
            !fields.includes('x-license-key') ||
            fields.some((x) => !allowed.includes(x))
          )
            return empty(403)
          headers.set('Access-Control-Allow-Methods', methods.join(', '))
          headers.set('Access-Control-Allow-Headers', allowed.join(', '))
          return empty(204)
        }
      }
      if (!methods.includes(method)) return empty(405)
      const ip = h.get('CF-Connecting-IP')
      if (!ip || !(await env.RATE.limit({ key: ip })).success) return empty(429)
      const [actual, expected] = await Promise.all([digest(h.get('x-license-key') ?? ''), digest(env.SCRIPT_KEY)])
      if (!(crypto.subtle as unknown as WorkerCrypto).timingSafeEqual(actual, expected)) return empty(403)
      const match = h.get('If-Match')
      const create = h.get('If-None-Match')
      if (
        (match !== null && !tag.safeParse(match).success) ||
        (create !== null && (method !== 'PUT' || match !== null || create !== '*'))
      )
        return empty(400)
      const internal = new Headers()
      if (match) internal.set('If-Match', match)
      if (create) internal.set('If-None-Match', create)
      let body: string | undefined
      if (method === 'PUT') {
        if (
          !/^text\/markdown(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(h.get('Content-Type') ?? '') ||
          h.has('Content-Encoding') ||
          !req.body
        )
          return empty(415)
        try {
          const raw = await boundedText(req.body, 240000, true)
          if (Array.from(raw).length > 60000 || textProblem(raw)) return empty(400)
          const normalized = raw.normalize('NFKC')
          if (
            SECRET_FORMATS.some((re) => normalized.search(re) >= 0) ||
            /(?:^|[^0-9a-f])[0-9a-f]{40}(?![0-9a-f])/i.test(normalized)
          )
            return empty(400)
          body = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
        } catch {
          return empty(400)
        }
      }
      const response = await env.SCRIPTS.getByName('latest').fetch('https://internal.invalid/', {
        method,
        headers: internal,
        ...(body !== undefined && { body }),
      })
      if (!response.ok) return empty(response.status)
      const version = response.headers.get('ETag')
      if (version) headers.set('ETag', version)
      if (method !== 'GET') return empty(204)
      headers.set('Content-Type', 'text/markdown; charset=utf-8')
      return new Response(await response.arrayBuffer(), { headers })
    } catch {
      return empty(503)
    }
  },
}

export class ScriptStore {
  constructor(private ctx: DurableObjectState) {
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS draft (id INTEGER PRIMARY KEY CHECK(id=1), revision TEXT NOT NULL, body TEXT NOT NULL)',
    )
  }
  async fetch(req: Request) {
    const sql = this.ctx.storage.sql
    const match = req.headers.get('If-Match')
    const conflict = () => new Response(null, { status: 412 })
    if (req.method === 'GET') {
      const row = sql
        .exec<{ revision: string; body: string }>('SELECT revision,body FROM draft WHERE id=1')
        .toArray()[0]
      if (match && match !== row?.revision) return conflict()
      return row ? new Response(row.body, { headers: { ETag: row.revision } }) : new Response(null, { status: 404 })
    }
    if (req.method === 'DELETE') {
      if (match) {
        if (!sql.exec('DELETE FROM draft WHERE id=1 AND revision=?', match).rowsWritten) return conflict()
      } else sql.exec('DELETE FROM draft WHERE id=1')
      return new Response(null, { status: 204 })
    }
    if (req.method !== 'PUT') return new Response(null, { status: 405 })
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await req.arrayBuffer())
    const revision = '"' + crypto.randomUUID() + '"'
    const result = match
      ? sql.exec('UPDATE draft SET revision=?,body=? WHERE id=1 AND revision=?', revision, text, match)
      : req.headers.has('If-None-Match')
        ? sql.exec('INSERT OR IGNORE INTO draft VALUES(1,?,?)', revision, text)
        : sql.exec('INSERT OR REPLACE INTO draft VALUES(1,?,?)', revision, text)
    return result.rowsWritten ? new Response(null, { status: 204, headers: { ETag: revision } }) : conflict()
  }
}
