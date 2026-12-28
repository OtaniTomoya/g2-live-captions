import type { DurableObjectNamespace, RateLimit, SubtleCrypto as WorkerCrypto } from '@cloudflare/workers-types'
import type { z } from 'zod'
import { boundedBytes } from './form'

const origin = (s: string) => s.startsWith('https://') && new URL(s).origin === s
const digest = (s: string) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))

export function privateStorage<
  E extends { APP_ORIGIN: string; SERVICE_ORIGIN: string; RATE: RateLimit },
  C extends { op: string },
>(config: {
  path: string
  namespace: string
  key: (env: E) => string
  store: (env: E) => DurableObjectNamespace
  credential: z.ZodType<string>
  command: z.ZodType<C>
  bytes: (command: C) => number | undefined
}) {
  const keyHeader = 'x-' + config.namespace + '-key'
  const commandHeader = 'x-' + config.namespace + '-command'
  const allowed = [keyHeader, commandHeader, 'content-type']
  return {
    async fetch(req: Request, env: E) {
      const headers = new Headers({
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        Vary: 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers',
      })
      const empty = (status: number) => new Response(null, { status, headers })
      try {
        const h = req.headers
        const ip = h.get('CF-Connecting-IP')
        if (
          !ip ||
          !origin(env.SERVICE_ORIGIN) ||
          !origin(env.APP_ORIGIN) ||
          env.SERVICE_ORIGIN === env.APP_ORIGIN ||
          req.url !== env.SERVICE_ORIGIN + config.path ||
          h.get('Origin') !== env.APP_ORIGIN ||
          !config.credential.safeParse(config.key(env)).success ||
          h.has('Cookie') ||
          h.has('Authorization') ||
          h.has('Upgrade') ||
          h.has('Content-Encoding')
        )
          return empty(403)
        headers.set('Access-Control-Allow-Origin', env.APP_ORIGIN)
        if (req.method === 'OPTIONS') {
          const fields =
            h
              .get('Access-Control-Request-Headers')
              ?.toLowerCase()
              .split(',')
              .map((s) => s.trim()) ?? []
          if (
            h.get('Access-Control-Request-Method') !== 'POST' ||
            !fields.includes(keyHeader) ||
            !fields.includes(commandHeader) ||
            fields.some((s) => !allowed.includes(s))
          )
            return empty(403)
          headers.set('Access-Control-Allow-Methods', 'POST')
          headers.set('Access-Control-Allow-Headers', allowed.join(', '))
          return empty(204)
        }
        if (req.method !== 'POST') return empty(405)
        if (!(await env.RATE.limit({ key: ip })).success) return empty(429)
        const [actual, expected] = await Promise.all([digest(h.get(keyHeader) ?? ''), digest(config.key(env))])
        if (!(crypto.subtle as unknown as WorkerCrypto).timingSafeEqual(actual, expected)) return empty(403)
        let command: C
        let body: Uint8Array<ArrayBuffer> | undefined
        try {
          const raw = h.get(commandHeader) ?? ''
          if (raw.length > 256) return empty(400)
          command = config.command.parse(JSON.parse(raw))
          const size = config.bytes(command)
          if (size !== undefined) {
            if (!req.body || h.get('Content-Type') !== 'application/octet-stream') return empty(415)
            if (h.has('Content-Length') && h.get('Content-Length') !== String(size)) return empty(400)
            body = await boundedBytes(req.body, size)
            if (body.length !== size) return empty(400)
          } else if (req.body) return empty(400)
        } catch {
          return empty(400)
        }
        const r = await config
          .store(env)
          .getByName('owner')
          .fetch('https://internal.invalid/', {
            method: 'POST',
            headers: { command: JSON.stringify(command) },
            ...(body && { body }),
          })
        if (!r.ok || r.status === 204) return empty(r.status)
        headers.set('Content-Type', command.op === 'read' ? 'application/octet-stream' : 'application/json')
        return new Response(await r.arrayBuffer(), { headers, status: r.status })
      } catch {
        return empty(503)
      }
    },
  }
}
