import type {
  DurableObjectNamespace,
  RateLimit,
  SendEmail,
  SubtleCrypto as WorkerCrypto,
} from '@cloudflare/workers-types'
import { z } from 'zod'
import { fields } from './form'

export interface MailEnv {
  MAIL: SendEmail
  MAIL_FROM: string
  MAIL_TO: string
  MAIL_KEY: string
  APP_ORIGIN: string
  SERVICE_ORIGIN: string
  QUEUE: DurableObjectNamespace
  RATE: RateLimit
}
const bytes = (s: string) => new TextEncoder().encode(s)
const origin = (s: string) => s.startsWith('https://') && new URL(s).origin === s
export async function mailPin(env: MailEnv, key: z.ZodString, extra: string[] = []) {
  if (
    !key.safeParse(env.MAIL_KEY).success ||
    !z.email().safeParse(env.MAIL_FROM).success ||
    !z.email().safeParse(env.MAIL_TO).success ||
    !origin(env.SERVICE_ORIGIN) ||
    !origin(env.APP_ORIGIN) ||
    env.SERVICE_ORIGIN === env.APP_ORIGIN
  )
    throw new Error()
  const digest = await crypto.subtle.digest(
    'SHA-256',
    bytes(JSON.stringify([env.MAIL_KEY, env.MAIL_FROM, env.MAIL_TO, env.SERVICE_ORIGIN, env.APP_ORIGIN, ...extra])),
  )
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
}
export function mailRoute<T extends MailEnv>(
  path: string,
  key: z.ZodString,
  commands: z.ZodType,
  fingerprint: (env: T) => Promise<string>,
  immediate = false,
) {
  return {
    async fetch(req: Request, env: T) {
      const headers = new Headers({
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      })
      const fail = (status: number) => Response.json({ error: 'unavailable' }, { status, headers })
      let uncertain = false
      try {
        if (
          req.url !== env.SERVICE_ORIGIN + path ||
          req.headers.get('Origin') !== env.APP_ORIGIN ||
          req.headers.has('Cookie')
        )
          return fail(403)
        const config = await fingerprint(env)
        headers.set('Access-Control-Allow-Origin', env.APP_ORIGIN)
        if (req.method === 'OPTIONS') {
          headers.set('Access-Control-Allow-Methods', 'POST')
          headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type')
          return new Response(null, { status: 204, headers })
        }
        const ip = req.headers.get('CF-Connecting-IP')
        if (!ip || !(await env.RATE.limit({ key: ip })).success) return fail(429)
        const secret = req.headers.get('Authorization') ?? ''
        if (
          !secret.startsWith('Bearer ') ||
          !key.safeParse(secret.slice(7)).success ||
          !(crypto.subtle as unknown as WorkerCrypto).timingSafeEqual(bytes(secret.slice(7)), bytes(env.MAIL_KEY))
        )
          return fail(403)
        const input = await fields(req, immediate)
        const cmd = commands.parse(input)
        const queue = env.QUEUE.getByName('owner')
        uncertain = immediate && input.action === 'deliver'
        const result = await queue.fetch('https://internal.invalid/', {
          method: 'POST',
          body: JSON.stringify({ cmd, config }),
        })
        if (!result.ok) return uncertain ? Response.json({ state: 'unknown' }, { headers }) : fail(503)
        return Response.json(await result.json(), { headers })
      } catch {
        return uncertain ? Response.json({ state: 'unknown' }, { headers }) : fail(400)
      }
    },
  }
}
