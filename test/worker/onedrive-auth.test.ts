import { runInDurableObject } from 'cloudflare:test'
import { env as bindings } from 'cloudflare:workers'
import { calculatePKCECodeChallenge, generateRandomCodeVerifier } from 'oauth4webapi'
import { afterEach, expect, it, vi } from 'vitest'
import type { Env } from '../../worker'
import worker from '../../worker/onedrive'
import { graphScope } from '../../worker/onedrive/limits'

const origin = 'https://onedrive-auth.invalid'
const app = 'https://app.invalid'
const config = {
  SERVICE_ORIGIN: origin,
  APP_ORIGIN: app,
  ONEDRIVE_CLIENT_ID: 'drive-client',
  ONEDRIVE_CLIENT_SECRET: 'synthetic-drive-secret',
  ONEDRIVE_ENVELOPE_KEY: btoa('z'.repeat(32)),
  ...(bindings as Pick<Env, 'PAIRS' | 'RATE'>),
}
const token = {
  access_token: 'synthetic-access',
  refresh_token: 'synthetic-refresh',
  token_type: 'Bearer',
  scope: 'Files.ReadWrite.AppFolder',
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
it.each(['normal', 'expired', 'short'])('binds OneDrive authorization to the browser and app %s', async (kind) => {
  const network = vi.fn(async () => Response.json(token))
  vi.stubGlobal('fetch', network)
  expect(await (await send('/connect')).text()).toContain('OneDrive')
  const verifier = generateRandomCodeVerifier()
  const challenge = await calculatePKCECodeChallenge(verifier)
  const { code } = await (await send('/start', { challenge })).json<{ code: string }>()
  const auth = await send('/authorize', { code })
  const url = new URL(auth.headers.get('location')!)
  expect(url.origin).toBe('https://login.microsoftonline.com')
  expect(url.searchParams.get('scope')).toBe(graphScope + ' offline_access')
  expect(url.searchParams.get('state')).toBeTruthy()
  expect(url.searchParams.get('code_challenge_method')).toBe('S256')
  expect(auth.headers.get('content-security-policy')).not.toContain('accounts.google.com')
  const stub = (bindings as { PAIRS: DurableObjectNamespace }).PAIRS.getByName(
    await calculatePKCECodeChallenge('onedrive:' + code),
  )
  const short = Date.now() + 30000
  if (kind === 'short')
    await runInDurableObject(stub, (_, ctx) => {
      ctx.storage.sql.exec('UPDATE pair SET expires=?', short)
    })

  expect(url.searchParams.get('client_id')).toBe(config.ONEDRIVE_CLIENT_ID)
  expect(url.searchParams.get('code_challenge')).toBe(challenge)
  const cookie = (r: Response) => r.headers.get('set-cookie')!.split(';')[0]!
  expect(cookie(auth)).toMatch(/^__Host-g2-onedrive=/)
  const start = Date.now()
  const result = await send('/callback?code=synthetic&state=' + url.searchParams.get('state'), undefined, cookie(auth))
  const html = await (await send('/confirm', undefined, cookie(result))).text()
  expect(html).toContain('55秒')
  const expires = await runInDurableObject(
    stub,
    (_, ctx) => ctx.storage.sql.exec<{ expires: number }>('SELECT expires FROM pair').one().expires,
  )
  if (kind === 'short') expect(expires).toBe(short)
  else {
    expect(expires).toBeGreaterThanOrEqual(start + 55000)
    expect(expires).toBeLessThanOrEqual(Date.now() + 55000)
  }

  const confirmation = html.match(/<strong>(.*?)<\/strong>/)![1]!
  const body = { code, confirmation, verifier }
  if (kind === 'expired') {
    await runInDurableObject(stub, (_, ctx) => {
      ctx.storage.sql.exec('UPDATE pair SET expires=0')
    })
    expect((await send('/finish', body)).status).toBe(400)
    expect(network).not.toHaveBeenCalled()
    return
  }
  const received = await (await send('/finish', body)).json<{ envelope: string }>()
  expect(received).toMatchObject({ scope: graphScope, access: token.access_token })
  expect((await send('/finish', body)).status).toBe(400)
  expect(network).toHaveBeenCalledOnce()
  expect((await send('/revoke', { envelope: received.envelope })).status).toBe(400)
  expect(network).toHaveBeenCalledOnce()
})
