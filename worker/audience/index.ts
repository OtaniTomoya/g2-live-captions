import type {
  DurableObjectNamespace,
  DurableObjectState,
  Fetcher,
  RateLimit,
  SubtleCrypto as WorkerCrypto,
} from '@cloudflare/workers-types'
import { z } from 'zod'
import { SECRET_FORMATS } from '../../src/secret-formats'
import { fields } from '../form'
import { guestAsset } from './assets'

export interface Env {
  ASSETS: Fetcher
  APP_ORIGIN: string
  SERVICE_ORIGIN: string
  QUESTION_KEY: string
  ROOMS: DurableObjectNamespace
  VENUE: RateLimit
  RATE: RateLimit
}

const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const randomCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (n) => alphabet[n & 31]).join('')
const randomId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('')
const id = z.string().regex(/^[0-9a-f]{32}$/)
const code = z.string().regex(/^[A-HJ-NP-Z2-9]{6}$/)
const secret = z.string().regex(/^g2qa_[A-Za-z0-9_-]{43}$/)
const room = z.strictObject({ code, session: id })
const participant = room.extend({ guest: z.string().regex(/^g2qg_[a-f0-9]{32}$/) })
function plain(max: number) {
  return z
    .string()
    .refine((s) => !/[\p{C}\p{Zl}\p{Zp}]/u.test(s))
    .trim()
    .min(1)
    .refine((s) => {
      const value = s.normalize('NFKC')
      return (
        Array.from(s).length <= max &&
        !SECRET_FORMATS.some((re) => value.search(re) >= 0) &&
        !/(?:[a-z0-9_-]{32,}|g2\w{2}_|(?:access_)?token=|\/\/|\b(?:data:[^,\s]*,|(?:tel|sms|mailto|javascript|https?):)|www\.|[\p{L}\d-]+\.\p{L}{2,}|[a-z\d-]+。[a-z]{2,}|@)/iu.test(
          value,
        )
      )
    })
}
const present = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('start') }),
  room.extend({ action: z.literal('list') }),
  room.extend({ action: z.literal('close') }),
  room.extend({ action: z.literal('answer'), id }),
])
const guests = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('join'), code, session: id.optional() }),
  participant.extend({ action: z.literal('ask'), requestId: id, text: plain(240), name: plain(32).optional() }),
  participant.extend({ action: z.literal('vote'), id }),
  participant.extend({ action: z.literal('list') }),
])
type Command = z.infer<typeof present> | z.infer<typeof guests>
const bytes = (s: string) => new TextEncoder().encode(s)
const origin = (s: string) => s.startsWith('https://') && new URL(s).origin === s
export default {
  async fetch(req: Request, env: Env) {
    const headers = new Headers({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    })
    const fail = (status: number) => Response.json({ error: 'unavailable' }, { status, headers })
    try {
      const owner = req.url === env.SERVICE_ORIGIN + '/present'
      if (
        !origin(env.SERVICE_ORIGIN) ||
        !origin(env.APP_ORIGIN) ||
        env.SERVICE_ORIGIN === env.APP_ORIGIN ||
        !secret.safeParse(env.QUESTION_KEY).success
      )
        return fail(403)
      if (req.method === 'GET') return await guestAsset(req, env.SERVICE_ORIGIN, env.ASSETS, headers)
      if (
        (!owner && req.url !== env.SERVICE_ORIGIN + '/guest') ||
        req.headers.get('Origin') !== (owner ? env.APP_ORIGIN : env.SERVICE_ORIGIN) ||
        req.headers.has('Cookie')
      )
        return fail(403)
      if (owner) {
        headers.set('Access-Control-Allow-Origin', env.APP_ORIGIN)
        if (req.method === 'OPTIONS') {
          headers.set('Access-Control-Allow-Methods', 'POST')
          headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type')
          return new Response(null, { status: 204, headers })
        }
      }
      const ip = req.headers.get('CF-Connecting-IP')
      if (!ip || !(await (owner ? env.RATE : env.VENUE).limit({ key: ip })).success) return fail(429)
      const auth = req.headers.get('Authorization')
      if (
        owner
          ? !auth?.startsWith('Bearer ') ||
            !secret.safeParse(auth.slice(7)).success ||
            !(crypto.subtle as unknown as WorkerCrypto).timingSafeEqual(bytes(auth.slice(7)), bytes(env.QUESTION_KEY))
          : auth !== null
      )
        return fail(403)
      const cmd = (owner ? present : guests).parse(await fields(req))
      if (
        !owner &&
        !(await env.RATE.limit({ key: 'guest' in cmd ? 'guest:' + (await digest(cmd.guest)) : 'join:' + ip })).success
      )
        return fail(429)
      const target = cmd.action === 'start' ? randomCode() : cmd.code
      const response = await env.ROOMS.getByName(target).fetch('https://internal.invalid/', {
        method: 'POST',
        body: JSON.stringify(cmd),
      })
      if (!response.ok) return fail(response.status)
      const result = await response.json<Record<string, unknown>>()
      return Response.json(cmd.action === 'start' ? { code: target, ...result } : result, { headers })
    } catch {
      return fail(400)
    }
  },
}

async function digest(token: string) {
  const hash = await crypto.subtle.digest('SHA-256', bytes(token))
  return btoa(String.fromCharCode(...new Uint8Array(hash)))
}
const lifetime = 12 * 3600000
type State = { session: string; closed: boolean; expires: number }
const reject = (status = 403) => new Response(null, { status })
export class AudienceRoom {
  constructor(private ctx: DurableObjectState) {}
  private async current() {
    const storage = this.ctx.storage
    const state = await storage.get<State>('room')
    if (state && Date.now() >= state.expires) {
      await storage.deleteAll()
      return
    }
    return state
  }
  async alarm() {
    await this.ctx.blockConcurrencyWhile(async () => {
      const state = await this.current()
      if (state) await this.ctx.storage.setAlarm(state.expires)
    })
  }
  async fetch(req: Request) {
    const cmd = (await req.json()) as Command
    const guest = cmd.action === 'join' ? 'g2qg_' + randomId() : ''
    const token = 'guest' in cmd ? await digest(cmd.guest) : guest ? await digest(guest) : ''
    return this.ctx.blockConcurrencyWhile(async () => {
      try {
        const state = await this.current()
        const storage = this.ctx.storage
        const sql = storage.sql
        const now = Date.now()
        if (cmd.action === 'start') {
          if (state) return reject(409)
          const session = randomId()
          const expires = now + 2 * lifetime
          await storage.setAlarm(expires)
          sql.exec('CREATE TABLE IF NOT EXISTS guests(token TEXT PRIMARY KEY)')
          sql.exec(
            'CREATE TABLE IF NOT EXISTS questions(id TEXT UNIQUE, token TEXT, request TEXT, text TEXT, name TEXT, votes INTEGER DEFAULT 0, answered INTEGER DEFAULT 0, UNIQUE(token,request))',
          )
          sql.exec('CREATE TABLE IF NOT EXISTS votes(id TEXT, token TEXT, PRIMARY KEY(id,token))')
          await storage.put('room', { session, closed: false, expires })
          return Response.json({ session })
        }
        if (!state || (cmd.session !== undefined && cmd.session !== state.session)) return reject()
        const closed = state.closed || now >= state.expires - lifetime
        if (cmd.action === 'close') {
          if (!closed) {
            const expires = now + lifetime
            await storage.setAlarm(expires)
            await storage.put('room', { ...state, closed: true, expires })
          }
          return Response.json({ closed: true })
        }
        if (closed) return reject(410)
        if (cmd.action === 'join') {
          if ((sql.exec('SELECT COUNT(*) n FROM guests').one().n as number) >= 500) return reject(409)
          sql.exec('INSERT INTO guests VALUES(?)', token)
          return Response.json({ guest, session: state.session })
        }
        if (token && !sql.exec('SELECT 1 FROM guests WHERE token=?', token).toArray().length) return reject()
        if (cmd.action === 'list') {
          const rows = sql
            .exec(
              'SELECT q.id,q.text,q.name,q.votes,EXISTS(SELECT 1 FROM votes v WHERE v.id=q.id AND v.token=?) voted FROM questions q WHERE q.answered=0 ORDER BY votes DESC,q.rowid',
              token,
            )
            .toArray()
          return Response.json({ questions: rows.map((row) => ({ ...row, voted: !!row.voted })) })
        }
        if (cmd.action === 'ask') {
          const name = cmd.name ?? ''
          const prior = sql
            .exec('SELECT id,text,name FROM questions WHERE token=? AND request=?', token, cmd.requestId)
            .toArray()[0]
          if (prior)
            return prior.text === cmd.text && prior.name === name ? Response.json({ id: prior.id }) : reject(409)
          const counts = sql
            .exec<{ total: number; mine: number }>(
              'SELECT COUNT(*) total,COUNT(CASE WHEN token=? THEN 1 END) mine FROM questions',
              token,
            )
            .one()
          if (counts.total >= 100 || counts.mine >= 5) return reject(409)
          const question = randomId()
          sql.exec(
            'INSERT INTO questions(id,token,request,text,name) VALUES(?,?,?,?,?)',
            question,
            token,
            cmd.requestId,
            cmd.text,
            name,
          )
          return Response.json({ id: question })
        }
        const item = sql.exec('SELECT answered FROM questions WHERE id=?', cmd.id).toArray()[0]
        if (!item) return reject(404)
        if (cmd.action === 'answer') sql.exec('UPDATE questions SET answered=1 WHERE id=?', cmd.id)
        else {
          if (item.answered) return reject(409)
          storage.transactionSync(() => {
            sql.exec('INSERT OR IGNORE INTO votes VALUES(?,?)', cmd.id, token)
            sql.exec('UPDATE questions SET votes=votes+1 WHERE id=? AND changes()=1', cmd.id)
          })
        }
        return Response.json({ id: cmd.id })
      } catch {
        return reject(503)
      }
    })
  }
}
