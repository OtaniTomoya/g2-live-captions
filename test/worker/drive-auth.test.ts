import { env as bindings } from 'cloudflare:workers'
import { calculatePKCECodeChallenge, generateRandomCodeVerifier } from 'oauth4webapi'
import { afterEach, expect, it, vi } from 'vitest'
import type { Env } from '../../worker'
import worker from '../../worker/drive'
import { calendarScope, driveScope, googleClient } from '../../worker/google'

const origin = 'https://drive-auth.invalid'
const app = 'https://app.invalid'
const config = {
  SERVICE_ORIGIN: origin,
  APP_ORIGIN: app,
  DRIVE_CLIENT_ID: 'drive-client',
  DRIVE_CLIENT_SECRET: 'synthetic-drive-secret',
  DRIVE_ENVELOPE_KEY: btoa('z'.repeat(32)),
  ...(bindings as Pick<Env, 'PAIRS' | 'RATE'>),
}
const google = {
  SERVICE_ORIGIN: origin,
  GOOGLE_CLIENT_ID: config.DRIVE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET: config.DRIVE_CLIENT_SECRET,
  ENVELOPE_KEY: config.DRIVE_ENVELOPE_KEY,
}
const token = {
  access_token: 'synthetic-access',
  refresh_token: 'synthetic-refresh',
  token_type: 'Bearer',
  scope: 'https://www.googleapis.com/auth/drive.file',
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
it('uses only drive.file from the Drive entry point', async () => {
  const network = vi.fn(async () => Response.json(token))
  vi.stubGlobal('fetch', network)
  expect(await (await send('/connect')).text()).toContain('Google ドライブ')
  const verifier = generateRandomCodeVerifier()
  const challenge = await calculatePKCECodeChallenge(verifier)
  const { code } = await (await send('/start', { challenge })).json<{ code: string }>()
  const auth = await send('/authorize', { code })
  const url = new URL(auth.headers.get('location')!)
  expect(url.searchParams.get('scope')).toBe(token.scope)
  expect(url.searchParams.get('client_id')).toBe(config.DRIVE_CLIENT_ID)
  expect(url.searchParams.get('code_challenge')).toBe(challenge)
  const cookie = (r: Response) => r.headers.get('set-cookie')!.split(';')[0]!
  expect(cookie(auth)).toMatch(/^__Host-g2-drive=/)
  const result = await send('/callback?code=synthetic&state=' + url.searchParams.get('state'), undefined, cookie(auth))
  const html = await (await send('/confirm', undefined, cookie(result))).text()
  expect(html).toContain('会話の要約を文書に保存')
  const confirmation = html.match(/<strong>(.*?)<\/strong>/)![1]!
  const body = { code, confirmation, verifier }
  const received = await (await send('/finish', body)).json<{ envelope: string }>()
  expect(received).toMatchObject({ scope: token.scope, access: token.access_token })
  expect((await send('/finish', body)).status).toBe(400)
  expect(network).toHaveBeenCalledOnce()
  await expect(googleClient(calendarScope).open(google, 'refresh', received.envelope)).rejects.toThrow()
})
it('refuses Calendar envelopes before any external call even with identical secrets', async () => {
  const network = vi.fn()
  vi.stubGlobal('fetch', network)
  const envelope = await googleClient(calendarScope).seal(google, 'refresh', 'synthetic-refresh')
  for (const path of ['/refresh', '/revoke']) expect((await send(path, { envelope })).status).toBe(400)
  expect(network).not.toHaveBeenCalled()
})
it.each([calendarScope, undefined, driveScope + ' ' + calendarScope])(
  'rejects scope mismatch %# on exchange and renewal',
  async (scope) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ ...token, scope })),
    )
    const client = googleClient(driveScope)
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
