import { z } from 'zod'
import { containsStoredKey, hasDedicatedKey, type Settings, transientKeyConflict } from './config'
import { abortable } from './llm/client'
import { TESSIE_API } from './providers'
import { limitedBody } from './search'
import { SECRET_FORMATS } from './secret-formats'
import { vehicleId, vehicleSnapshot } from './tessie-state'

type VehicleSource = {
  vin: string
  token: string
  settings: Settings
  signal: AbortSignal
  current: () => boolean
  verify: () => Promise<boolean>
}
const accessToken = z
  .string()
  .min(20)
  .max(4096)
  .regex(/^[A-Za-z0-9._~+|/-]+=*$/)
  .refine(
    (value) =>
      !SECRET_FORMATS.some((pattern) => value.search(pattern) >= 0) &&
      !hasDedicatedKey(value) &&
      !/^(?:sk-|gsk_|tvly-|AIza|gh[pousr]_|xai-|ya29\.|Bearer|https?:)/i.test(value),
  )
type Snapshot = NonNullable<ReturnType<typeof vehicleSnapshot>>
type Result = { vehicle: Snapshot } | { error: 'unsafe' | 'cancelled' | 'access' | 'missing' | 'rate' | 'unavailable' }
export async function readVehicle({ vin, token, settings, current, verify, signal }: VehicleSource): Promise<Result> {
  try {
    if (
      !vehicleId.safeParse(vin).success ||
      !accessToken.safeParse(token).success ||
      transientKeyConflict(token, settings)
    )
      return { error: 'unsafe' }
    const url = TESSIE_API + '/' + vin + '/state'
    if (containsStoredKey(url, settings) || url.includes(token)) return { error: 'unsafe' }
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)])
    const live = () => !settings.privateMode && !deadline.aborted && current()
    if (!live() || !(await abortable(verify(), deadline)) || !live()) return { error: 'cancelled' }
    const res = await abortable(
      fetch(url, {
        method: 'GET',
        signal: deadline,
        headers: { Authorization: 'Bearer ' + token },
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
      }),
      deadline,
    )
    if (!live() || res.redirected || res.status !== 200) {
      void res.body?.cancel().catch(() => {})
      if (!live()) return { error: 'cancelled' }
      if (res.status === 401 || res.status === 403) return { error: 'access' }
      if (res.status === 404) return { error: 'missing' }
      if (res.status === 429) return { error: 'rate' }
      return { error: 'unavailable' }
    }
    const raw: unknown = await abortable(limitedBody(res, deadline, 128 * 1024).json(), deadline)
    if (!live() || !(await abortable(verify(), deadline)) || !live()) return { error: 'cancelled' }
    const vehicle = vehicleSnapshot(vin, raw, Date.now())
    return vehicle ? { vehicle } : { error: 'unavailable' }
  } catch {
    return { error: signal.aborted ? 'cancelled' : 'unavailable' }
  }
}
