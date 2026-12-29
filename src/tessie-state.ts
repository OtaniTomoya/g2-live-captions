import { z } from 'zod'

export const vehicleId = z.string().regex(/^[A-HJ-NPR-Z0-9]{17}$/)
const stamp = z.int().positive().max(8640000000000000)
const sample = z.object({
  vin: vehicleId,
  state: z.string().optional(),
  access_type: z.string().optional(),
  in_service: z.boolean().nullish(),
  charge_state: z.object({
    timestamp: stamp,
    battery_level: z.int().min(0).max(100),
    battery_range: z.number().min(0).max(2000),
    charging_state: z.string().nullish(),
  }),
  vehicle_state: z.object({
    timestamp: stamp,
    locked: z.boolean(),
    is_user_present: z.boolean().nullish(),
  }),
  climate_state: z
    .object({
      timestamp: stamp,
      is_climate_on: z.boolean().nullish(),
      climate_keeper_mode: z.string().nullish(),
    })
    .nullish()
    .catch(null),
  drive_state: z
    .object({
      timestamp: stamp,
      shift_state: z.string().nullish(),
      speed: z.union([z.number(), z.string().transform((value) => (/^0(?:\.0+)?$/.test(value) ? 0 : null))]).nullish(),
    })
    .nullish()
    .catch(null),
})
export function vehicleSnapshot(vin: string, value: unknown, now: number) {
  const parsed = sample.safeParse(value)
  if (!parsed.success || parsed.data.vin !== vin || !Number.isSafeInteger(now)) return
  const { charge_state: charge, vehicle_state: vehicle, climate_state: climate, drive_state: drive } = parsed.data
  if ([charge, vehicle, climate, drive].some((x) => x && x.timestamp > now)) return
  const charging = charge.charging_state
  return {
    percent: charge.battery_level,
    km: Math.round(charge.battery_range * 1.609344),
    charging:
      charging === 'Charging'
        ? 'charging'
        : charging === 'Complete'
          ? 'complete'
          : charging === 'Stopped'
            ? 'stopped'
            : charging === 'Disconnected'
              ? 'disconnected'
              : 'unknown',
    batteryAt: charge.timestamp,
    locked: vehicle.locked,
    lockAt: vehicle.timestamp,
    climate: climate?.is_climate_on ?? null,
    climateAt: climate?.timestamp ?? null,
    onlineOwner:
      parsed.data.state === 'online' && parsed.data.access_type === 'OWNER' && parsed.data.in_service === false,
    empty: vehicle.is_user_present === false,
    parkedAt: drive?.shift_state === 'P' && drive.speed === 0 ? drive.timestamp : null,
    keeperOff: climate?.climate_keeper_mode === 'off',
  } as const
}
