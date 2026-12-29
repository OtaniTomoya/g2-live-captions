import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SettingsSchema } from '../src/config'
import { HOME_ASSISTANT_ORIGINS, homeOrigin, isAllowedOrigin, networkWhitelist, TESSIE_API } from '../src/providers'
import { readVehicle } from '../src/tessie'

const vin = 'B'.repeat(17)
const token = 'synthetic|' + 'k'.repeat(36)
const now = Date.now() - 5000
const response = {
  vin,
  charge_state: { timestamp: now, battery_level: 64, battery_range: 200 },
  vehicle_state: { timestamp: now, locked: true },
  drive_state: { timestamp: now, latitude: 1, longitude: 2 },
  name: 'secret',
}
const source = () => ({
  vin,
  token,
  settings: SettingsSchema.parse({}),
  current: () => true,
  verify: async () => true,
  signal: new AbortController().signal,
})
const get = vi.fn(async () => Response.json(response))
beforeEach(() => {
  vi.stubGlobal('fetch', get)
})
afterEach(() => {
  get.mockReset()
  vi.unstubAllGlobals()
  ;(HOME_ASSISTANT_ORIGINS as Set<string>).delete(TESSIE_API)
})
it('reserves a single dedicated API host', () => {
  vi.stubGlobal('origin', 'https://app.example.invalid')
  ;(HOME_ASSISTANT_ORIGINS as Set<string>).add(TESSIE_API)
  expect(homeOrigin()).toBeUndefined()
  expect(networkWhitelist().filter((v) => v.includes('tessie'))).toEqual(['https://api.tessie.com'])
  expect(isAllowedOrigin(TESSIE_API, 'llm')).toBe(false)
  expect(isAllowedOrigin(TESSIE_API, 'stt')).toBe(false)
})
it('uses one explicit VIN and the Authorization header only', async () => {
  const out = await readVehicle(source())
  expect(out).toMatchObject({ vehicle: { percent: 64, locked: true } })
  expect(get).toHaveBeenCalledExactlyOnceWith(
    'https://api.tessie.com/' + vin + '/state',
    expect.objectContaining({
      method: 'GET',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      cache: 'no-store',
      headers: { Authorization: 'Bearer ' + token },
    }),
  )
  for (const value of [vin, token, 'secret', 'latitude', 'longitude']) expect(JSON.stringify(out)).not.toContain(value)
})
it.each([
  { vin: '../' + vin },
  { vin: vin + '?' },
  { vin: 'I'.repeat(17) },
  { token: '' },
  { token: token + '\n' },
  { token: 'sk_live_' + 'a'.repeat(32) },
  { token: 'rk_live_' + 'a'.repeat(32) },
  { token: 'sk-' + token },
  { token: 'github_pat_' + 'a'.repeat(50) },
  { current: () => false },
  { verify: async () => false },
  { signal: AbortSignal.abort() },
])('never sends invalid or cancelled requests %#', async (change) => {
  expect(await readVehicle({ ...source(), ...change })).toHaveProperty('error')
  expect(get).not.toHaveBeenCalled()
})
it.each([token, 'prefix' + token, token.slice(0, 25), vin])('blocks a credential collision %#', async (key) => {
  const s = source()
  s.settings.search.tavily.apiKey = key
  expect(await readVehicle(s)).toEqual({ error: 'unsafe' })
  expect(get).not.toHaveBeenCalled()
})
it('never contacts the server in private mode', async () => {
  const s = source()
  s.settings.privateMode = true
  expect(await readVehicle(s)).toEqual({ error: 'cancelled' })
  expect(get).not.toHaveBeenCalled()
})
it('rechecks persisted settings after the response', async () => {
  let n = 0
  expect(await readVehicle({ ...source(), verify: async () => ++n === 1 })).toEqual({ error: 'cancelled' })
  expect(get).toHaveBeenCalledTimes(1)
})
it('stops after a navigation during the settings check', async () => {
  const c = new AbortController()
  expect(
    await readVehicle({
      ...source(),
      signal: c.signal,
      verify: async () => {
        c.abort()
        return true
      },
    }),
  ).toEqual({ error: 'cancelled' })
  expect(get).not.toHaveBeenCalled()
})
it.each([301, 401, 403, 404, 429, 500])('never retries or releases error details %i', async (status) => {
  get.mockImplementationOnce(async () => new Response(token, { status }))
  const result = await readVehicle(source())
  expect(result).toHaveProperty('error')
  expect(JSON.stringify(result)).not.toContain(token)
  expect(get).toHaveBeenCalledTimes(1)
})
it('rejects an oversized body even with a valid projection', async () => {
  get.mockImplementationOnce(async () => Response.json({ ...response, name: 'a'.repeat(131072) }))
  expect(await readVehicle(source())).toEqual({ error: 'unavailable' })
})
it('aborts a slow response when the editor closes', async () => {
  const c = new AbortController()
  get.mockImplementationOnce(async () => {
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{'))
        },
      }),
    )
  })
  const pending = readVehicle({ ...source(), signal: c.signal })
  await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(1))
  c.abort()
  expect(await pending).toEqual({ error: 'cancelled' })
  expect(get).toHaveBeenCalledTimes(1)
})
it('does not expose errors from the fetch layer', async () => {
  get.mockRejectedValueOnce(new Error(vin + token))
  expect(await readVehicle(source())).toEqual({ error: 'unavailable' })
})
