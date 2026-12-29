import { afterEach, expect, it, vi } from 'vitest'
import { SettingsSchema } from '../src/config'
import { type Action, eligible, reviewVehicle } from '../src/tessie-command'
import { vehicleSnapshot } from '../src/tessie-state'

const vin = 'B'.repeat(17),
  token = 'synthetic|' + 'x'.repeat(36)
const now = Date.now() - 1000
const car = {
  vin,
  state: 'online',
  access_type: 'OWNER',
  in_service: false,
  charge_state: { timestamp: now, battery_level: 50, battery_range: 200, charging_state: 'Disconnected' },
  drive_state: { timestamp: now, shift_state: 'P', speed: '0' },
  vehicle_state: { timestamp: now, locked: false, is_user_present: false },
  climate_state: { timestamp: now, is_climate_on: false, climate_keeper_mode: 'off' },
}
function setup(action: Action = 'lock', before = car, after = before) {
  const controller = new AbortController()
  const source = {
    vin,
    token,
    settings: SettingsSchema.parse({}),
    current: () => true,
    verify: async () => true,
    signal: controller.signal,
  }
  const request = vi
    .fn(async () => Response.json({ result: true }))
    .mockImplementationOnce(async () => Response.json(after))
  vi.stubGlobal('fetch', request)
  const s = vehicleSnapshot(vin, before, Date.now())!
  return { source, request, controller, s, send: reviewVehicle(source, s, action) }
}
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
it.each([
  'lock',
  'unlock',
  'start_charging',
  'stop_charging',
  'start_climate',
  'stop_climate',
  'remote_start',
] as const)('checks and submits %s once', async (action) => {
  const { send, request } = setup(action, {
    ...car,
    vehicle_state: { ...car.vehicle_state, locked: action === 'unlock' },
    charge_state: {
      ...car.charge_state,
      charging_state:
        action === 'start_charging' ? 'Stopped' : action === 'stop_charging' ? 'Charging' : 'Disconnected',
    },
    climate_state: { ...car.climate_state, is_climate_on: action === 'stop_climate' },
  })
  expect(await Promise.all([send(true, true, vin.slice(-6)), send(true, true, vin.slice(-6))])).toEqual([
    'reported',
    'refused',
  ])
  expect(request).toHaveBeenCalledTimes(2)
  expect(request).toHaveBeenNthCalledWith(
    2,
    'https://api.tessie.com/' + vin + '/command/' + action + '?wait_for_completion=true&max_attempts=1',
    expect.objectContaining({
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      headers: { Authorization: 'Bearer ' + token },
    }),
  )
})
it.each([
  { state: 'offline' },
  { in_service: true },
  { access_type: 'DRIVER' },
  { drive_state: { ...car.drive_state, speed: '2' } },
  { vehicle_state: { ...car.vehicle_state, is_user_present: true } },
  { vehicle_state: { ...car.vehicle_state, locked: true } },
  { charge_state: { ...car.charge_state, timestamp: now - 1 } },
])('refuses changes %#', async (patch) => {
  const { send, request } = setup('lock', car, { ...car, ...patch })
  expect(await send(true, false, '')).toBe('refused')
  expect(request).toHaveBeenCalledTimes(1)
})
it('requires fresh samples, safety and vehicle confirmation', async () => {
  const { send, s, request } = setup('remote_start')
  expect(eligible(s, now + 90000)).toEqual([])
  expect(await send(true, false, vin.slice(-6))).toBe('refused')
  expect(await send(true, true, '')).toBe('refused')
  expect(await send(false, true, vin.slice(-6))).toBe('refused')
  vi.spyOn(Date, 'now').mockReturnValue(now + 32000)
  expect(await send(true, true, vin.slice(-6))).toBe('refused')
  expect(request).not.toHaveBeenCalled()
})
it.each([
  () => Response.json({ result: false }),
  () => Response.json({ result: 'true' }),
  () => Response.json({ result: true }, { status: 202 }),
  () => Response.json({ result: true, reason: 'x'.repeat(4096) }),
  () => new Response('invalid'),
  () => {
    throw new Error('secret')
  },
])('reports ambiguous outcomes without replay %#', async (respond) => {
  const { send, request } = setup()
  request.mockImplementationOnce(async () => respond())
  expect(await send(true, false, '')).toBe('uncertain')
  expect(await send(true, false, '')).toBe('refused')
  expect(request).toHaveBeenCalledTimes(2)
})
it('aborts between confirmation and dispatch', async () => {
  const { send, controller, request } = setup()
  const result = send(true, false, '')
  controller.abort()
  expect(await result).toBe('refused')
  expect(request.mock.calls.length).toBeLessThanOrEqual(1)
})
it('treats interruption during dispatch as uncertain and refuses replay', async () => {
  const { send, controller, request } = setup()
  request.mockImplementationOnce(async () => {
    controller.abort()
    return Response.json({ result: true })
  })
  expect(await send(true, false, '')).toBe('uncertain')
  expect(await send(true, false, '')).toBe('refused')
  expect(request).toHaveBeenCalledTimes(2)
})
it('serializes simultaneous confirmations from two editors for one VIN', async () => {
  const first = setup()
  const second = setup()
  expect(await Promise.all([first.send(true, false, ''), second.send(true, false, '')])).toEqual([
    'reported',
    'refused',
  ])
  expect(second.request).toHaveBeenCalledTimes(2)
})
it('rejects persisted settings changes at the end of the preflight', async () => {
  const { source, request, s } = setup()
  const verify = vi.fn(async () => false).mockResolvedValueOnce(true)
  const send = reviewVehicle({ ...source, verify }, s, 'lock')
  expect(await send(true, false, '')).toBe('refused')
  expect(verify).toHaveBeenCalledTimes(2)
  expect(request).toHaveBeenCalledTimes(1)
})
it('expires a reviewed sample even if the new sample is fresh', async () => {
  const { source, request, s } = setup()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const verify = vi.fn(async () => {
    clock.mockReturnValue(now + 3000)
    return true
  })
  const send = reviewVehicle({ ...source, verify }, { ...s, lockAt: now - 88000 }, 'lock')
  expect(await send(true, false, '')).toBe('refused')
  expect(request).not.toHaveBeenCalled()
})
it.each([null, 'dog', 'camp', 'on'])('refuses climate commands in keeper mode %s', (mode) => {
  const snapshot = vehicleSnapshot(
    vin,
    { ...car, climate_state: { ...car.climate_state, climate_keeper_mode: mode } },
    now,
  )!
  expect(eligible(snapshot, now)).not.toContain('start_climate')
})
it.each(['charging', 'unknown', 'complete', 'stopped'] as const)(
  'requires disconnection before keyless driving %s',
  (charging) => {
    const { s } = setup()
    expect(eligible({ ...s, charging }, now)).not.toContain('remote_start')
  },
)
it('does not claim success when persisted settings changed during POST', async () => {
  const { source, s, request } = setup()
  const verify = vi
    .fn(async () => false)
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(true)
  const send = reviewVehicle({ ...source, verify }, s, 'lock')
  expect(await send(true, false, '')).toBe('uncertain')
  expect(request).toHaveBeenCalledTimes(2)
  expect(verify).toHaveBeenCalledTimes(3)
})
