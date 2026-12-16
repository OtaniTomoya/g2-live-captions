import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { DurableObjectState } from '@cloudflare/workers-types'
import { calculatePKCECodeChallenge, generateRandomCodeVerifier } from 'oauth4webapi'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CALENDAR_SCOPE } from '../src/calendar'
import worker, { CalendarPair, type Env } from '../worker'
import { open, requestGoogle, seal } from '../worker/google'

const host = 'https://sign-in.invalid'
const app = 'https://app.invalid'
const token = {
  token_type: 'Bearer',
  access_token: 'synthetic-access',
  refresh_token: 'synthetic-refresh',
  expires_in: 3600,
  scope: CALENDAR_SCOPE,
}
const network = vi.fn<typeof fetch>()
const stores = new Map<string, { db: DatabaseSync; pair: CalendarPair }>()
function getByName(name: string) {
  let entry = stores.get(name)
  if (!entry) {
    const db = new DatabaseSync(':memory:')
    const storage = {
      sql: {
        exec(sql: string, ...values: SQLInputValue[]) {
          const rows = db.prepare(sql).all(...values)
          return { toArray: () => rows }
        },
      },
      setAlarm: vi.fn(),
      deleteAll: () => db.exec('DROP TABLE pair'),
      transactionSync(run: () => unknown) {
        db.exec('BEGIN')
        try {
          const value = run()
          db.exec('COMMIT')
          return value
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
      },
    }
    entry = { db, pair: new CalendarPair({ storage } as unknown as DurableObjectState) }
    stores.set(name, entry)
  }
  const { pair } = entry
  return { fetch: (url: string, init: RequestInit) => pair.fetch(new Request(url, init)) }
}
const env = {
  SERVICE_ORIGIN: host,
  APP_ORIGIN: app,
  GOOGLE_CLIENT_ID: 'fixture',
  GOOGLE_CLIENT_SECRET: 'synthetic-secret',
  ENVELOPE_KEY: btoa('x'.repeat(32)),
  PAIRS: { getByName },
  RATE: { limit: async () => ({ success: true }) },
} as unknown as Env
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  network.mockReset().mockImplementation(async () => Response.json(token))
  vi.stubGlobal('fetch', network)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  for (const { db } of stores.values()) db.close()
  stores.clear()
})
function send(path: string, init: RequestInit = {}) {
  return worker.fetch(
    new Request(host + path, { ...init, headers: { 'CF-Connecting-IP': '192.0.2.1', ...init.headers } }),
    env,
  )
}
function post(path: string, fields: Record<string, string>, origin = app) {
  return send(path, {
    method: 'POST',
    headers: { Origin: origin, 'X-G2-Pair': '1' },
    body: new URLSearchParams(fields),
  })
}
const cookie = (r: Response) => r.headers.get('set-cookie')!.split(';')[0]!
async function initiate() {
  const verifier = generateRandomCodeVerifier()
  const challenge = await calculatePKCECodeChallenge(verifier)
  const { code, expires } = await (await post('/start', { challenge })).json()
  expect(code).toHaveLength(12)
  const res = await post('/authorize', { code }, host)
  expect(res.status).toBe(303)
  expect(res.headers.get('set-cookie')).toContain('Secure; HttpOnly; SameSite=Lax; Path=/')
  const auth = new URL(res.headers.get('Location')!)
  expect(auth.origin + auth.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth')
  expect(Object.fromEntries(auth.searchParams)).toMatchObject({
    scope: CALENDAR_SCOPE,
    access_type: 'offline',
    include_granted_scopes: 'false',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    redirect_uri: host + '/callback',
  })
  for (const secret of [code, verifier, env.GOOGLE_CLIENT_SECRET]) expect(auth.href).not.toContain(secret)
  const state = auth.searchParams.get('state')!
  const callback = (query = 'code=synthetic-grant', value = cookie(res)) =>
    send('/callback?state=' + state + '&' + query, { headers: { Cookie: value } })
  return { callback, verifier, code, expires, state, res }
}
async function ready() {
  const { callback, code, verifier, expires } = await initiate()
  const result = await callback()
  expect(result.headers.get('location')).toBe('/confirm')
  expect(result.headers.get('referrer-policy')).toBe('no-referrer')
  expect(result.headers.get('set-cookie')).not.toContain('synthetic-grant')
  expect((await callback()).headers.get('location')).toBe('/failed')
  const page = await send('/confirm', { headers: { Cookie: cookie(result) } })
  const confirmation = (await page.text()).match(/<strong>(.*?)<\/strong>/)?.[1]
  if (!confirmation) throw new Error()
  for (const { db } of stores.values())
    expect(JSON.stringify(db.prepare('SELECT * FROM pair').all())).not.toContain('synthetic-grant')
  return { data: { confirmation, code, verifier }, expires }
}
it('exchanges only once, rotates and revokes through fixed Google endpoints', async () => {
  const { data } = await ready()
  expect((await post('/finish', { ...data, verifier: generateRandomCodeVerifier() })).status).toBe(400)
  const results = await Promise.all(Array.from({ length: 8 }, () => post('/finish', data)))
  expect(results.filter((r) => r.ok)).toHaveLength(1)
  expect(network).toHaveBeenCalledTimes(1)
  const success = results.find((r) => r.ok)!
  expect(success.headers.get('cache-control')).toBe('no-store')
  expect(success.headers.get('access-control-allow-origin')).toBe(app)
  const received = await success.json()
  expect(received).toMatchObject({ access: token.access_token, scope: CALENDAR_SCOPE, expiresIn: 3600 })
  expect(JSON.stringify(received)).not.toContain(token.refresh_token)
  network.mockResolvedValueOnce(Response.json({ ...token, refresh_token: undefined }))
  const kept = await (await post('/refresh', { envelope: received.envelope })).json()
  network.mockResolvedValueOnce(Response.json({ ...token, refresh_token: 'rotated' }))
  const next = await (await post('/refresh', { envelope: kept.envelope })).json()
  network.mockResolvedValueOnce(new Response(''))
  expect(await (await post('/revoke', { envelope: next.envelope })).json()).toEqual({ revoked: true })
  expect(network).toHaveBeenCalledTimes(4)
  for (const [index, [url, init]] of network.mock.calls.entries()) {
    expect(url).toBe('https://oauth2.googleapis.com/' + (index === 3 ? 'revoke' : 'token'))
    expect(init).toMatchObject({ method: 'POST', redirect: 'manual', credentials: 'omit' })
    const body = new URLSearchParams(String(init?.body))
    expect(body.get('client_secret')).toBe(env.GOOGLE_CLIENT_SECRET)
    if (index === 0)
      expect(Object.fromEntries(body)).toMatchObject({ code: 'synthetic-grant', code_verifier: data.verifier })
    else if (index === 3) expect(body.get('token')).toBe('rotated')
    else expect(body.get('refresh_token')).toBe(token.refresh_token)
  }
})
it('binds browser, issuer and state and rejects repeated fields and reflected errors', async () => {
  const a = await initiate()
  const b = await initiate()
  for (const response of [
    await a.callback(undefined, cookie(b.res)),
    await a.callback(undefined, ''),
    await a.callback(undefined, cookie(a.res) + '; ' + cookie(a.res)),
    await a.callback('code=fixture&state=' + a.state),
    await a.callback('code=a&code=b'),
    await a.callback('code=a&iss=https://wrong.invalid'),
    await a.callback('error=access_denied&error_description=synthetic'),
  ]) {
    expect(response.status).toBe(303)
    expect(['/failed', '/denied']).toContain(response.headers.get('location'))
    expect(await response.text()).not.toContain('synthetic')
  }
  expect((await post('/authorize', { code: a.code }, host)).status).toBe(400)
  expect(network).not.toHaveBeenCalled()
})
it.each(['cancel', 'timeout', 'guesses'])('prevents exchange after %s', async (kind) => {
  const { data, expires } = await ready()
  if (kind === 'cancel') expect((await post('/cancel', { code: data.code, verifier: data.verifier })).ok).toBe(true)
  else if (kind === 'timeout') vi.setSystemTime(expires)
  else
    for (let n = 0; n < 5; n++)
      expect(
        (await post('/finish', { ...data, confirmation: data.confirmation === 'AAAAAAAA' ? 'BBBBBBBB' : 'AAAAAAAA' }))
          .ok,
      ).toBe(false)
  expect((await post('/finish', data)).ok).toBe(false)
  expect(network).not.toHaveBeenCalled()
})
it('keeps live rows on early alarms, erases expired data and tolerates repeated alarms', async () => {
  const { expires } = await ready()
  for (const { pair, db } of stores.values()) {
    await pair.alarm()
    expect(db.prepare('SELECT * FROM pair').all()).toHaveLength(1)
    vi.setSystemTime(expires)
    await pair.alarm()
    await pair.alarm()
    expect(() => db.prepare('SELECT * FROM pair')).toThrow()
  }
})
it('rejects unapproved origins, oversized and duplicate submissions, missing headers, URL data and throttled requests', async () => {
  const challenge = 'a'.repeat(43)
  for (const response of [
    await post('/start', { challenge }, host),
    await post('/start', { challenge }, 'null'),
    await post('/start?x=y', { challenge }),
    await post('/start', { challenge: 'x'.repeat(17000) }),
    await send('/start', { method: 'POST', headers: { Origin: app }, body: new URLSearchParams({ challenge }) }),
    await send('/start', {
      method: 'POST',
      headers: { Origin: app, 'X-G2-Pair': '1' },
      body: new URLSearchParams({ challenge, extra: 'x' }),
    }),
    await post('/authorize', { code: 'A'.repeat(12) }, app),
  ])
    expect(response.status).toBe(400)
  expect((await send('/start', { method: 'OPTIONS', headers: { Origin: app } })).status).toBe(204)
  const denied = await worker.fetch(new Request(host + '/connect', { headers: { 'CF-Connecting-IP': '192.0.2.1' } }), {
    ...env,
    RATE: { limit: async () => ({ success: false }) },
  })
  expect(denied.status).toBe(429)
  expect(stores.size).toBe(0)
})
it('binds refresh credentials to purpose, client, encryption key and service', async () => {
  const value = await seal(env, 'refresh', token.refresh_token)
  for (const other of [
    { GOOGLE_CLIENT_ID: 'other' },
    { SERVICE_ORIGIN: 'https://other.invalid' },
    { ENVELOPE_KEY: btoa('z'.repeat(32)) },
  ])
    await expect(open({ ...env, ...other }, 'refresh', value)).rejects.toThrow()
  await expect(open(env, 'browser', value)).rejects.toThrow()
  expect((await post('/revoke', { envelope: value + 'a' })).ok).toBe(false)
  expect(network).not.toHaveBeenCalled()
})
const invalidTokens = [
  { token_type: 'DPoP' },
  { token_type: '' },
  { expires_in: 0 },
  { expires_in: -1 },
  { expires_in: 0.25 },
  { expires_in: 86401 },
  { expires_in: undefined },
  { access_token: ' ' },
  { access_token: 'mock\nother' },
  { access_token: 'mock,other' },
  { refresh_token: ' ' },
  { refresh_token: 'mock\nother' },
  { scope: undefined },
  { scope: 'https://www.googleapis.com/auth/calendar.events.owned.readonly extra' },
  { scope: 'other' },
]
it.each([...invalidTokens, { refresh_token: undefined }])('fails closed on invalid grant %j', async (override) => {
  network.mockResolvedValueOnce(Response.json({ ...token, ...override }))
  await expect(
    requestGoogle(env, { grant: 'fixture', state: 's', verifier: generateRandomCodeVerifier() }),
  ).rejects.toThrow()
})
it('never forwards failures or allows replay after a failed exchange', async () => {
  const { data } = await ready()
  network.mockResolvedValueOnce(Response.redirect('https://other.invalid', 307))
  expect(await (await post('/finish', data)).json()).toEqual({ error: 'failed' })
  expect((await post('/finish', data)).ok).toBe(false)
  expect(network).toHaveBeenCalledTimes(1)
})
it('allows an Origin on same-origin form posts and strips callback query even on errors', async () => {
  expect((await send('/connect')).headers.get('referrer-policy')).toBe('same-origin')
  const { callback } = await initiate()
  const denied = await callback('error=access_denied')
  expect(denied.headers.get('location')).toBe('/denied')
  expect(await (await send('/denied')).text()).toContain('管理者')
  const limited = await worker.fetch(
    new Request(host + '/callback?code=fixture', { headers: { 'CF-Connecting-IP': '192.0.2.1' } }),
    { ...env, RATE: { limit: async () => ({ success: false }) } },
  )
  expect(limited.headers.get('location')).toBe('/failed')
  expect(limited.headers.get('referrer-policy')).toBe('no-referrer')
})
it.each(['exchange', 'refresh'])('rejects partial numeric lifetime before normalization on %s', async (kind) => {
  network.mockResolvedValueOnce(Response.json({ ...token, expires_in: '3600oops' }))
  const op =
    kind === 'exchange'
      ? { grant: 'fixture', state: 's', verifier: generateRandomCodeVerifier() }
      : { envelope: await seal(env, 'refresh', token.refresh_token), revoke: false }
  await expect(requestGoogle(env, op)).rejects.toThrow()
})
it('does not clear the active browser cookie on an obsolete callback from another tab', async () => {
  const first = await initiate()
  const second = await initiate()
  const active = cookie(second.res)
  const outdated = await first.callback('code=old', active)
  expect(outdated.headers.get('location')).toBe('/failed')
  expect(outdated.headers.has('set-cookie')).toBe(false)
  expect((await second.callback('code=current', active)).headers.get('location')).toBe('/confirm')
})
