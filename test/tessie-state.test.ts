import { expect, it } from 'vitest'
import { vehicleSnapshot } from '../src/tessie-state'

const vin = 'A'.repeat(17)
const now = 1800000000000
const car = {
  vin,
  state: 'online',
  access_type: 'OWNER',
  in_service: false,
  display_name: 'private name',
  charge_state: { timestamp: now, battery_level: 0, battery_range: 100, charging_state: 'Stopped' },
  vehicle_state: { timestamp: now, locked: false, is_user_present: false },
  climate_state: { timestamp: now, is_climate_on: true, climate_keeper_mode: 'off' },
  drive_state: { timestamp: now, speed: 0, shift_state: 'P', latitude: 1, longitude: 2 },
}
it('projects only selected vehicle fields with distance in km', () => {
  expect(vehicleSnapshot(vin, car, now)).toStrictEqual({
    percent: 0,
    km: 161,
    charging: 'stopped',
    batteryAt: now,
    locked: false,
    lockAt: now,
    climate: true,
    climateAt: now,
    onlineOwner: true,
    empty: true,
    parkedAt: now,
    keeperOff: true,
  })
})
it.each([
  { vin: 'B'.repeat(17) },
  { vehicle_state: null },
  { vehicle_state: { timestamp: now, locked: 'false' } },
  { charge_state: { ...car.charge_state, battery_level: 101 } },
  { charge_state: { ...car.charge_state, battery_range: -0.1 } },
  { drive_state: { timestamp: now + 1 } },
])('rejects mismatched, invalid and future states %#', (patch) => {
  expect(vehicleSnapshot(vin, { ...car, ...patch }, now)).toBeUndefined()
})
it.each([{ speed: null }, { speed: 1 }, { shift_state: 'D' }, { shift_state: null }])(
  'does not infer parking %#',
  (patch) => {
    expect(vehicleSnapshot(vin, { ...car, drive_state: { ...car.drive_state, ...patch } }, now)?.parkedAt).toBeNull()
  },
)
it('retains old timestamps and fails closed on missing capability flags', () => {
  expect(vehicleSnapshot(vin, { ...car, access_type: null }, now)).toBeUndefined()
  expect(
    vehicleSnapshot(
      vin,
      {
        ...car,
        climate_state: null,
        drive_state: null,
        in_service: null,
        vehicle_state: { timestamp: now - 1200000, locked: true },
      },
      now,
    ),
  ).toMatchObject({
    empty: false,
    onlineOwner: false,
    keeperOff: false,
    climate: null,
    parkedAt: null,
    lockAt: now - 1200000,
  })
})
it.each([
  ['0', now],
  ['0.0', now],
  ['0.02', null],
  ['string', null],
  ['', null],
  ['  ', null],
  ['0x0', null],
  ['00mph', null],
] as const)('reads but never assumes parking for string speed %s', (speed, parkedAt) => {
  const snapshot = vehicleSnapshot(vin, { ...car, drive_state: { ...car.drive_state, speed } }, now)
  expect(snapshot).toMatchObject({ km: 161, percent: 0, locked: false, parkedAt })
})
it('preserves valid readouts without an optional drive or climate timestamp', () => {
  const snapshot = vehicleSnapshot(
    vin,
    { ...car, drive_state: { shift_state: 'P', speed: 0 }, climate_state: { is_climate_on: false } },
    now,
  )
  expect(snapshot).toMatchObject({
    km: 161,
    percent: 0,
    locked: false,
    parkedAt: null,
    climate: null,
    climateAt: null,
    keeperOff: false,
  })
})
