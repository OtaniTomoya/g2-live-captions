import { containsStoredKey, homeKeyConflict, type Settings } from './config'
import { homeEntity, homeState } from './home-state'
import { homeToken } from './home-token'
import { abortable } from './llm/client'
import { homeOrigin } from './providers'
import { limitedBody } from './search'

type Source = {
  origin: string
  token: string
  entity: string
  settings: Settings
  current: () => boolean
  verify: () => Promise<boolean>
  signal: AbortSignal
}
type Result =
  | { error: 'access' | 'unavailable' | 'cancelled' | 'unsafe' | 'rate' | 'missing' }
  | { device: NonNullable<ReturnType<typeof homeState>> }
export async function probeHomeDevice(source: Source): Promise<Result> {
  const saved = source.settings.home
  if (
    saved &&
    (saved.origin !== source.origin ||
      saved.apiKey !== source.token ||
      saved.devices.some((d) => d.entity === source.entity))
  )
    return { error: 'unsafe' }
  return request(source)
}
export async function readHomeDevice(source: Omit<Source, 'origin' | 'token'> & { revision: string }): Promise<Result> {
  const saved = source.settings.home
  if (
    !saved ||
    saved.revision !== source.revision ||
    !saved.devices.some((d) => d.entity === source.entity && d.enabled)
  )
    return { error: 'cancelled' }
  return request({ ...source, origin: saved.origin, token: saved.apiKey })
}
async function request({ origin, token, entity, settings, current, verify, signal }: Source): Promise<Result> {
  try {
    if (
      !origin ||
      origin !== homeOrigin() ||
      !homeEntity.safeParse(entity).success ||
      !homeToken.safeParse(token).success ||
      homeKeyConflict(token, settings) ||
      containsStoredKey(origin + '/api/states/' + entity, settings)
    )
      return { error: 'unsafe' }
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(10000)])
    const active = () => !deadline.aborted && !settings.privateMode && origin === homeOrigin() && current()
    if (!active() || !(await abortable(verify(), deadline)) || !active()) return { error: 'cancelled' }
    const res = await abortable(
      fetch(origin + '/api/states/' + entity, {
        method: 'GET',
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        signal: deadline,
        headers: { Authorization: 'Bearer ' + token },
      }),
      deadline,
    )
    if (!active() || res.redirected || res.status !== 200) {
      void res.body?.cancel().catch(() => {})
      if (!active()) return { error: 'cancelled' }
      if (res.status === 401 || res.status === 403) return { error: 'access' }
      if (res.status === 404) return { error: 'missing' }
      if (res.status === 429) return { error: 'rate' }
      return { error: 'unavailable' }
    }
    const raw: unknown = await abortable(limitedBody(res, deadline, 65536).json(), deadline)
    if (!active() || !(await abortable(verify(), deadline)) || !active()) return { error: 'cancelled' }
    const device = homeState(entity, raw)
    return device ? { device } : { error: 'unavailable' }
  } catch {
    return { error: signal.aborted ? 'cancelled' : 'unavailable' }
  }
}
