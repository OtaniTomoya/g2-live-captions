import { expect, it, vi } from 'vitest'
import { canonicalBaseUrl, hasDedicatedKey, SettingsSchema } from '../src/config'
import { CHESLY_API, isAllowedOrigin, networkWhitelist } from '../src/providers'
import { scriptContainsSecret } from '../src/secret-formats'
import { readVehicle } from '../src/tessie'

const token = 'ck_live_' + 'z'.repeat(32)
it('reserves both the key and origin for Chesly', async () => {
  expect(hasDedicatedKey(token)).toBe(true)
  expect(scriptContainsSecret('message ' + token)).toBe(true)
  expect(canonicalBaseUrl('https://example.invalid/' + token)).toBeNull()
  expect(networkWhitelist().filter((v) => v === CHESLY_API)).toHaveLength(1)
  for (const kind of ['stt', 'llm'] as const) expect(isAllowedOrigin(CHESLY_API, kind)).toBe(false)
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  try {
    expect(
      await readVehicle({
        vin: 'B'.repeat(17),
        token,
        settings: SettingsSchema.parse({}),
        current: () => true,
        verify: async () => true,
        signal: new AbortController().signal,
      }),
    ).toEqual({ error: 'unsafe' })
    expect(fetch).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }
})

import { afterEach } from 'vitest'
import { discoverChesly } from '../src/chesly'

const me = { user: { id: 'usr_test' }, key: { id: 'key_123', scope: 'read' }, plan: { unused: 'private' } }
const inbox = { id: 'acct_123', network: 'email', display_name: 'テスト', status: 'connected' }
const opts = () => ({
  token,
  settings: SettingsSchema.parse({}),
  signal: new AbortController().signal,
  current: () => true,
  verify: async () => true,
})
function setup(accounts: unknown = [inbox], owner: unknown = me) {
  const mock = vi.fn(async () => Response.json({ accounts })).mockImplementationOnce(async () => Response.json(owner))
  vi.stubGlobal('fetch', mock)
  return mock
}
afterEach(() => {
  vi.unstubAllGlobals()
})
it('discovers account labels after checking identity without pulling messages', async () => {
  const mock = setup([{ ...inbox, private: 'do not retain' }])
  expect(await discoverChesly(opts())).toStrictEqual({
    owner: { user: 'usr_test', key: 'key_123', scope: 'read' },
    accounts: [inbox],
  })
  expect(mock).toHaveBeenCalledTimes(2)
  for (const [i, path] of ['me', 'accounts'].entries())
    expect(mock).toHaveBeenNthCalledWith(
      i + 1,
      'https://api.chesly.app/v1/' + path,
      expect.objectContaining({
        method: 'GET',
        headers: { Authorization: 'Bearer ' + token },
        redirect: 'error',
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      }),
    )
})
it.each([
  [inbox, inbox],
  [{ ...inbox, status: 'invalid' }],
  [{ ...inbox, id: '../other' }],
  [{ ...inbox, display_name: token }],
])('rejects unsafe accounts %#', async (...accounts) => {
  setup(accounts)
  expect(await discoverChesly(opts())).toHaveProperty('error')
})
it('stops before accounts if the key or scope changed', async () => {
  const mock = setup()
  expect(await discoverChesly({ ...opts(), expected: { user: 'usr_test', key: 'key_123', scope: 'full' } })).toEqual({
    error: 'changed',
  })
  expect(mock).toHaveBeenCalledTimes(1)
})
it.each([1, 2, 3])('checks settings at boundary %i', async (n) => {
  const mock = setup()
  let count = 0
  expect(await discoverChesly({ ...opts(), verify: async () => ++count !== n })).toEqual({ error: 'cancelled' })
  expect(mock).toHaveBeenCalledTimes(n - 1)
})
it.each([
  [401, 'access'],
  [403, 'access'],
  [402, 'plan'],
  [429, 'rate'],
  [500, 'unavailable'],
  [302, 'unavailable'],
] as const)('returns a safe failure on HTTP %i', async (status, error) => {
  const mock = vi.fn(async () => new Response(token, { status }))
  vi.stubGlobal('fetch', mock)
  expect(await discoverChesly(opts())).toEqual({ error })
  expect(mock).toHaveBeenCalledTimes(1)
})
it.each([
  'sk-' + 'a'.repeat(30),
  'ck_live_' + 'github_pat_' + 'a'.repeat(40),
  'ck_live_' + 'b'.repeat(21) + '\n',
  'ck_live_123',
])('does not send a malformed credential %#', async (value) => {
  const mock = setup()
  expect(await discoverChesly({ ...opts(), token: value })).toEqual({ error: 'unsafe' })
  expect(mock).not.toHaveBeenCalled()
})
it('refuses any saved-key overlap', async () => {
  const mock = setup()
  const source = opts()
  source.settings.search.tavily.apiKey = token.slice(-18)
  expect(await discoverChesly(source)).toEqual({ error: 'unsafe' })
  expect(mock).not.toHaveBeenCalled()
})
it('does not use a full key for writes during discovery', async () => {
  const mock = setup([{ ...inbox, status: 'disconnected' }], { ...me, key: { ...me.key, scope: 'full' } })
  expect(await discoverChesly(opts())).toMatchObject({
    owner: { scope: 'full' },
    accounts: [{ status: 'disconnected' }],
  })
  expect(mock).toHaveBeenCalledTimes(2)
  expect(mock).toHaveBeenNthCalledWith(2, CHESLY_API + '/v1/accounts', expect.objectContaining({ method: 'GET' }))
})
it('drops oversized replies and unknown permissions', async () => {
  for (const owner of [
    { ...me, plan: 'a'.repeat(65536) },
    { ...me, key: { ...me.key, scope: 'other' } },
  ]) {
    const mock = setup([], owner)
    expect(await discoverChesly(opts())).toEqual({ error: 'unavailable' })
    expect(mock).toHaveBeenCalledTimes(1)
  }
})
it('never reads accounts in private mode or when leaving the page', async () => {
  const mock = setup()
  const source = opts()
  source.settings.privateMode = true
  expect(await discoverChesly(source)).toEqual({ error: 'cancelled' })
  expect(mock).not.toHaveBeenCalled()
  const life = new AbortController()
  mock.mockReset().mockImplementationOnce(async () => {
    life.abort()
    return Response.json(me)
  })
  expect(await discoverChesly({ ...opts(), signal: life.signal })).toEqual({ error: 'cancelled' })
  expect(mock).toHaveBeenCalledTimes(1)
})
it('rejects a normalized credential in an inbox display name', async () => {
  const label = Array.from(token, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0)).join('')
  setup([{ ...inbox, display_name: label }])
  expect(await discoverChesly(opts())).toEqual({ error: 'unsafe' })
})
it('ignores provider text in thrown errors and never retries', async () => {
  const mock = vi.fn(async () => {
    throw new Error(token)
  })
  vi.stubGlobal('fetch', mock)
  expect(await discoverChesly(opts())).toEqual({ error: 'unavailable' })
  expect(mock).toHaveBeenCalledTimes(1)
})
it('aborts slow account discovery even when the API does not settle', async () => {
  const life = new AbortController()
  const mock = vi
    .fn(async () => {
      return new Promise<Response>(() => {})
    })
    .mockImplementationOnce(async () => Response.json(me))
  vi.stubGlobal('fetch', mock)
  const result = discoverChesly({ ...opts(), signal: life.signal })
  await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(2))
  life.abort()
  expect(await result).toEqual({ error: 'cancelled' })
  expect(mock).toHaveBeenCalledTimes(2)
})

import { credentialFor, DEFAULT_SETTINGS, loadSettings, parseSettings, UnreadableSettings } from '../src/config'

it('reads pre-Chesly settings without connecting or dropping other preferences', () => {
  const { chesly, ...old } = DEFAULT_SETTINGS
  expect(chesly).toBeNull()
  const migrated = parseSettings(JSON.stringify({ ...old, privateMode: true }))
  expect(migrated.chesly).toBeNull()
  expect(migrated.privateMode).toBe(true)
})
it.each(['https://api.openai.com', 'wss://api.deepgram.com', 'https://example.invalid'])(
  'does not release dedicated credentials to %s',
  (origin) => {
    expect(credentialFor({ apiKey: token, baseUrl: origin + '/v1', keyOrigin: origin })).toBeNull()
  },
)
it('refuses stored key reuse in an integration', async () => {
  const settings = SettingsSchema.parse({})
  settings.chesly = {
    apiKey: token,
    owner: { user: 'usr_demo', key: 'key_test', scope: 'read' },
    revision: crypto.randomUUID(),
  }
  settings.search.tavily.keyOrigin = settings.search.tavily.baseUrl
  settings.search.tavily.apiKey = token
  const recovered = parseSettings(JSON.stringify(settings))
  expect(recovered.search.tavily.apiKey).toBe('')
  expect(recovered.search.enabled).toBe(false)
  expect(recovered.chesly).toEqual(settings.chesly)
  settings.search.tavily.apiKey = token.slice(-20)
  expect(SettingsSchema.parse(settings).search.tavily.apiKey).toBe(token.slice(-20))
  expect(parseSettings(JSON.stringify(settings)).chesly).toBeNull()
  await expect(
    loadSettings({ get: async () => JSON.stringify(settings), set: async () => false }),
  ).rejects.toBeInstanceOf(UnreadableSettings)
})
it('allows joined emoji while rejecting directional overrides', async () => {
  const label = '家族 👨‍👩‍👧'
  setup([{ ...inbox, display_name: label }])
  expect(await discoverChesly(opts())).toMatchObject({ accounts: [{ display_name: label }] })
  setup([{ ...inbox, display_name: 'abc\u202Etest' }])
  expect(await discoverChesly(opts())).toHaveProperty('error')
})
it('rejects credentials visually joined across invisible characters', async () => {
  setup([{ ...inbox, display_name: token.replace('ck_', 'ck_\u200D') }])
  expect(await discoverChesly(opts())).toEqual({ error: 'unsafe' })
})
