import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { projectPreferences } from '../src/backup-preferences'
import { DEFAULT_SETTINGS, hasDedicatedKey, redact, SettingsSchema } from '../src/config'
import { probeHomeDevice, readHomeDevice } from '../src/home-read'
import { DASHBOARD_ORIGINS, HOME_ASSISTANT_ORIGINS } from '../src/providers'

const origin = 'https://home.example.invalid'
const token = [
  btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })),
  btoa(JSON.stringify({ iss: '0'.repeat(32), iat: 1700000000, exp: 2000000000 })).replace(/=/g, ''),
  'A'.repeat(43),
].join('.')
const entity = 'light.desk'
const data = { entity_id: entity, state: 'on', attributes: { friendly_name: 'never expose' } }
const opts = () => ({
  origin,
  token,
  entity,
  settings: SettingsSchema.parse(DEFAULT_SETTINGS),
  current: () => true,
  verify: async () => true,
  signal: new AbortController().signal,
})
const get = vi.fn(async () => Response.json(data))
beforeEach(() => {
  ;(HOME_ASSISTANT_ORIGINS as Set<string>).add(origin)
  vi.stubGlobal('origin', 'https://app.example.invalid')
  vi.stubGlobal('fetch', get)
})
afterEach(() => {
  for (const set of [HOME_ASSISTANT_ORIGINS, DASHBOARD_ORIGINS]) (set as Set<string>).delete(origin)
  vi.unstubAllGlobals()
  get.mockClear()
})
it('reads only one selected entity and omits private attributes', async () => {
  expect(await probeHomeDevice(opts())).toEqual({
    device: { domain: 'light', state: 'on', features: 0, sensitive: false },
  })
  expect(get).toHaveBeenCalledExactlyOnceWith(
    origin + '/api/states/' + entity,
    expect.objectContaining({
      method: 'GET',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      headers: { Authorization: 'Bearer ' + token },
    }),
  )
})
it.each([
  { origin: origin + '/' },
  { origin: 'https://other.invalid' },
  { token: 'invalid' },
  { entity: 'calendar.owner' },
  { entity: 'light.all' },
  { entity: 'light.desk?token=other' },
  { current: () => false },
  { verify: async () => false },
  { signal: AbortSignal.abort() },
])('blocks invalid input before sending %#', async (change) => {
  expect(await probeHomeDevice({ ...opts(), ...change })).toHaveProperty('error')
  expect(get).not.toHaveBeenCalled()
})
it('does not send a key to a shared service host', async () => {
  ;(DASHBOARD_ORIGINS as Set<string>).add(origin)
  expect(await probeHomeDevice(opts())).toEqual({ error: 'unsafe' })
  expect(get).not.toHaveBeenCalled()
})
it('checks persisted permission again after the response', async () => {
  let checks = 0
  expect(await probeHomeDevice({ ...opts(), verify: async () => ++checks === 1 })).toEqual({ error: 'cancelled' })
  expect(get).toHaveBeenCalledTimes(1)
})
it.each([401, 403, 404, 429, 500])('discards server text without retry on %i', async (status) => {
  get.mockResolvedValueOnce(new Response('private', { status }))
  const result = await probeHomeDevice(opts())
  expect(result).toHaveProperty('error')
  expect(JSON.stringify(result)).not.toContain('private')
  expect(get).toHaveBeenCalledTimes(1)
})
it('caps response bytes before projection', async () => {
  get.mockResolvedValueOnce(Response.json({ ...data, details: 'x'.repeat(65536) }))
  expect(await probeHomeDevice(opts())).toEqual({ error: 'unavailable' })
})
it('protects dedicated credentials without reserving unrelated JWTs', () => {
  expect(hasDedicatedKey(token)).toBe(true)
  expect(hasDedicatedKey('prefix' + token + 'suffix')).toBe(true)
  expect(redact('prefix ' + token + ' suffix', opts().settings)).toBe('prefix *** suffix')
  const wrong = token.split('.')
  wrong[1] = btoa(JSON.stringify({ sub: 'demo', iat: 1700000000, exp: 2000000000 })).replace(/=/g, '')
  expect(hasDedicatedKey(wrong.join('.'))).toBe(false)
})
it('refuses a token already used in a different credential', async () => {
  const source = opts()
  source.settings.search.tavily.apiKey = 'prefix' + token
  expect(await probeHomeDevice(source)).toEqual({ error: 'unsafe' })
  expect(get).not.toHaveBeenCalled()
})

import { containsIntegrationKey, loadSettings, saveSettings, withoutKeys } from '../src/config'

const device = { entity, label: '机の照明', enabled: false }
function configured() {
  const s = opts().settings
  s.home = { apiKey: token, origin, revision: crypto.randomUUID(), devices: [device] }
  return s
}
function store() {
  let text = ''
  return {
    get: async () => text,
    set: vi.fn(async (_key: string, value: string) => {
      text = value
      return true
    }),
  }
}
it('keeps server details out of exported settings and detects stored credentials', async () => {
  const kv = store()
  const s = configured()
  await saveSettings(kv, s)
  const saved = await loadSettings(kv)
  expect(saved.home).toEqual(s.home)
  expect(withoutKeys(saved).home).toBeNull()
  const text = JSON.stringify(projectPreferences(saved, []))
  for (const part of [token, entity, device.label, origin]) expect(text).not.toContain(part)
  expect(containsIntegrationKey(token, saved)).toBe(true)
  expect(redact(token, saved)).toBe('***')
})
it.each([
  [device, device],
  [device, { ...device, entity: 'light.back', label: '机の\u200b照明' }],
  [device, { ...device, entity: 'light.other' }],
  [{ ...device, label: '\u200b' }],
  [{ ...device, label: '\u202e照明' }],
  [{ ...device, entity: 'calendar.today' }],
  [{ ...device, label: 'sk-test-secret-value' }],
  [{ ...device, label: ' 照明' }],
])('rejects ambiguous or private device labels %#', async (...devices) => {
  const kv = store()
  const s = configured()
  if (s.home) s.home.devices = devices
  await expect(saveSettings(kv, s)).rejects.toThrow()
  expect(kv.set).not.toHaveBeenCalled()
})

it('permits only the selected and enabled device at this revision', async () => {
  const settings = configured()
  if (!settings.home) throw Error()
  const source = { ...opts(), settings, revision: settings.home.revision }
  const request = () => readHomeDevice(source)
  expect(await request()).toHaveProperty('error')
  expect(await probeHomeDevice(source)).toHaveProperty('error')
  settings.home.devices = [{ ...device, enabled: true }]
  expect(await readHomeDevice({ ...source, entity: 'light.other' })).toHaveProperty('error')
  expect(await readHomeDevice({ ...source, revision: crypto.randomUUID() })).toHaveProperty('error')
  expect(get).not.toHaveBeenCalled()
  expect(await request()).toHaveProperty('device')
  settings.home.origin = 'https://other.invalid'
  expect(await request()).toHaveProperty('error')
  settings.home = null
  expect(await request()).toHaveProperty('error')
  expect(get).toHaveBeenCalledTimes(1)
})
it('discards a response if a persisted permission was disabled elsewhere', async () => {
  const settings = configured()
  if (!settings.home) throw Error()
  settings.home.devices = [{ ...device, enabled: true }]
  const kv = store()
  await saveSettings(kv, settings)
  const verify = async () =>
    JSON.stringify((await loadSettings(kv)).home) === JSON.stringify(SettingsSchema.parse(settings).home)
  get.mockImplementationOnce(async () => {
    if (!settings.home) throw Error()
    await saveSettings(kv, {
      ...settings,
      home: { ...settings.home, revision: crypto.randomUUID(), devices: [device] },
    })
    return Response.json(data)
  })
  const read = () => readHomeDevice({ ...opts(), verify, settings, revision: settings.home?.revision ?? '' })
  expect(await read()).toEqual({ error: 'cancelled' })
  expect(await read()).toEqual({ error: 'cancelled' })
  expect(get).toHaveBeenCalledTimes(1)
})
it('blocks a private session and interruption during the permission check', async () => {
  const source = opts()
  source.settings.privateMode = true
  expect(await probeHomeDevice(source)).toEqual({ error: 'cancelled' })
  const controller = new AbortController()
  expect(
    await probeHomeDevice({
      ...opts(),
      signal: controller.signal,
      verify: async () => {
        controller.abort()
        return true
      },
    }),
  ).toEqual({ error: 'cancelled' })
  expect(get).not.toHaveBeenCalled()
})
