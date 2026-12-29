import { env as bindings } from 'cloudflare:workers'
import { calculatePKCECodeChallenge, generateRandomCodeVerifier } from 'oauth4webapi'
import { afterEach, expect, it, vi } from 'vitest'
import type { Env } from '../../worker'
import { calendarScope, driveScope, googleClient, tasksScope } from '../../worker/google'
import worker from '../../worker/tasks'

const origin = 'https://tasks-auth.invalid'
const app = 'https://app.invalid'
const config = {
  SERVICE_ORIGIN: origin,
  APP_ORIGIN: app,
  TASKS_CLIENT_ID: 'tasks-client',
  TASKS_CLIENT_SECRET: 'synthetic-tasks-secret',
  TASKS_ENVELOPE_KEY: btoa('z'.repeat(32)),
  ...(bindings as Pick<Env, 'PAIRS' | 'RATE'>),
}
const google = {
  SERVICE_ORIGIN: origin,
  GOOGLE_CLIENT_ID: config.TASKS_CLIENT_ID,
  GOOGLE_CLIENT_SECRET: config.TASKS_CLIENT_SECRET,
  ENVELOPE_KEY: config.TASKS_ENVELOPE_KEY,
}
const token = {
  access_token: 'synthetic-access',
  refresh_token: 'synthetic-refresh',
  token_type: 'Bearer',
  scope: 'https://www.googleapis.com/auth/tasks',
  expires_in: 3600,
}
function send(path: string, body?: Record<string, string>, cookie = '') {
  return worker.fetch(
    new Request(origin + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        'CF-Connecting-IP': '192.0.2.117',
        Origin: path === '/authorize' ? origin : app,
        'X-G2-Pair': '1',
        Cookie: cookie,
      },
      ...(body ? { body: new URLSearchParams(body) } : {}),
    }),
    config,
  )
}
afterEach(() => vi.unstubAllGlobals())
it('uses only tasks from the Tasks entry point', async () => {
  const network = vi.fn(async () => Response.json(token))
  vi.stubGlobal('fetch', network)
  expect(await (await send('/connect')).text()).toContain('すべてのリストのタスク')
  const verifier = generateRandomCodeVerifier()
  const challenge = await calculatePKCECodeChallenge(verifier)
  const { code } = await (await send('/start', { challenge })).json<{ code: string }>()
  const auth = await send('/authorize', { code })
  const url = new URL(auth.headers.get('location')!)
  expect(url.searchParams.get('include_granted_scopes')).toBe('false')
  expect(url.searchParams.get('scope')).toBe(token.scope)
  expect(url.searchParams.get('client_id')).toBe(config.TASKS_CLIENT_ID)
  expect(url.searchParams.get('code_challenge')).toBe(challenge)
  const cookie = (r: Response) => r.headers.get('set-cookie')!.split(';')[0]!
  expect(cookie(auth)).toMatch(/^__Host-g2-tasks=/)
  const result = await send('/callback?code=synthetic&state=' + url.searchParams.get('state'), undefined, cookie(auth))
  const html = await (await send('/confirm', undefined, cookie(result))).text()
  expect(html).toContain('やることを同期')
  const confirmation = html.match(/<strong>(.*?)<\/strong>/)![1]!
  const body = { code, confirmation, verifier }
  const received = await (await send('/finish', body)).json<{ envelope: string }>()
  expect(received).toMatchObject({ scope: token.scope, access: token.access_token })
  expect((await send('/finish', body)).status).toBe(400)
  expect(network).toHaveBeenCalledOnce()
  await expect(googleClient(calendarScope).open(google, 'refresh', received.envelope)).rejects.toThrow()
  await expect(googleClient(driveScope).open(google, 'refresh', received.envelope)).rejects.toThrow()
})
it.each([calendarScope, driveScope] as const)(
  'refuses foreign envelopes %# before any external call even with identical secrets',
  async (scope) => {
    const network = vi.fn()
    vi.stubGlobal('fetch', network)
    const envelope = await googleClient(scope).seal(google, 'refresh', 'synthetic-refresh')
    for (const path of ['/refresh', '/revoke']) expect((await send(path, { envelope })).status).toBe(400)
    expect(network).not.toHaveBeenCalled()
  },
)
it.each([calendarScope, driveScope, tasksScope + '.readonly', undefined, tasksScope + ' ' + calendarScope])(
  'rejects scope mismatch %# on exchange and renewal',
  async (scope) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ ...token, scope })),
    )
    const client = googleClient(tasksScope)
    const envelope = await client.seal(google, 'refresh', 'synthetic-refresh')
    await expect(client.requestGoogle(google, { envelope, revoke: false })).rejects.toThrow()
    await expect(
      client.requestGoogle(google, {
        grant: 'synthetic-grant',
        state: 'state',
        verifier: generateRandomCodeVerifier(),
      }),
    ).rejects.toThrow()
  },
)
it('refuses a mismatched OAuth state before exchange', async () => {
  const network = vi.fn()
  vi.stubGlobal('fetch', network)
  const challenge = await calculatePKCECodeChallenge(generateRandomCodeVerifier())
  const { code } = await (await send('/start', { challenge })).json<{ code: string }>()
  const auth = await send('/authorize', { code })
  const cookie = auth.headers.get('set-cookie')!.split(';')[0]!
  const result = await send('/callback?code=synthetic&state=other', undefined, cookie)
  expect(result.ok).toBe(false)
  expect(result.headers.get('location')).not.toContain('/confirm')
  expect(network).not.toHaveBeenCalled()
})
it('refreshes and revokes through the dedicated Google endpoints', async () => {
  const network = vi.fn(async (url: string | URL) =>
    String(url).endsWith('/revoke') ? new Response('') : Response.json(token),
  )
  vi.stubGlobal('fetch', network)
  const envelope = await googleClient(tasksScope).seal(google, 'refresh', 'synthetic-refresh')
  const next = await (await send('/refresh', { envelope })).json<{ envelope: string }>()
  expect(next).toMatchObject({ scope: tasksScope, access: token.access_token })
  expect(await (await send('/revoke', { envelope: next.envelope })).json()).toEqual({ revoked: true })
  expect(network.mock.calls.map(([url]) => String(url))).toEqual([
    'https://oauth2.googleapis.com/token',
    'https://oauth2.googleapis.com/revoke',
  ])
})
