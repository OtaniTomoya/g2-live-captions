import { z } from 'zod'
import { containsStoredKey } from './config'
import { abortable } from './llm/client'
import { TESSIE_API } from './providers'
import { limitedBody } from './search'
import { readVehicle } from './tessie'
import type { vehicleSnapshot } from './tessie-state'

type Snapshot = NonNullable<ReturnType<typeof vehicleSnapshot>>
type Source = Parameters<typeof readVehicle>[0]
export const actions = {
  lock: '施錠',
  unlock: '解錠',
  remote_start: '鍵なしで運転できるようにする',
  start_charging: '充電開始',
  stop_charging: '充電停止',
  start_climate: '空調オン',
  stop_climate: '空調オフ',
} as const
export type Action = keyof typeof actions
export function sensitive(action: Action) {
  return action === 'unlock' || action === 'remote_start'
}
export function eligible(s: Snapshot, now: number): Action[] {
  const fresh = (at: number | null) => at !== null && at <= now && now - at < 90000
  if (!s.onlineOwner || !s.empty || !fresh(s.parkedAt) || !fresh(s.lockAt) || !fresh(s.batteryAt)) return []
  const result: Action[] = [s.locked ? 'unlock' : 'lock']
  if (!s.locked && s.charging === 'disconnected') result.push('remote_start')
  if (s.charging === 'charging') result.push('stop_charging')
  if (s.charging === 'stopped') result.push('start_charging')
  if (s.keeperOff && s.climate !== null && fresh(s.climateAt)) result.push(s.climate ? 'stop_climate' : 'start_climate')
  return result
}
function unchanged(a: Snapshot, b: Snapshot) {
  return (
    b.lockAt >= a.lockAt &&
    b.batteryAt >= a.batteryAt &&
    (b.parkedAt ?? 0) >= (a.parkedAt ?? 0) &&
    (b.climateAt ?? 0) >= (a.climateAt ?? 0) &&
    a.locked === b.locked &&
    a.charging === b.charging &&
    a.climate === b.climate &&
    a.keeperOff === b.keeperOff
  )
}
const reply = z.object({ result: z.literal(true) })
const pending = new Set<string>()
export function reviewVehicle(source: Source, s: Snapshot, action: Action) {
  const start = Date.now(),
    clock = performance.now()
  let used = false
  const { vin, token, settings, signal, current } = source
  const live = () =>
    !signal.aborted &&
    !settings.privateMode &&
    current() &&
    Date.now() >= start &&
    Date.now() - start < 30000 &&
    performance.now() - clock < 30000 &&
    eligible(s, Date.now()).includes(action)
  return async (safe: boolean, risk: boolean, suffix: string): Promise<'refused' | 'reported' | 'uncertain'> => {
    if (used || pending.has(vin) || !safe || !live() || (sensitive(action) && (!risk || suffix !== vin.slice(-6))))
      return 'refused'
    used = true
    pending.add(vin)
    let sent = false
    try {
      const url = TESSIE_API + '/' + vin + '/command/' + action + '?wait_for_completion=true&max_attempts=1'
      if (containsStoredKey(url, settings) || url.includes(token)) return 'refused'
      const result = await readVehicle({ ...source, vin, token, settings, signal, current: live })
      if (
        !('vehicle' in result) ||
        !live() ||
        !unchanged(s, result.vehicle) ||
        !eligible(result.vehicle, Date.now()).includes(action)
      )
        return 'refused'
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)])
      sent = true
      const response = await abortable(
        fetch(url, {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + token },
          signal: deadline,
          cache: 'no-store',
          redirect: 'error',
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
        }),
        deadline,
      )
      if (response.status !== 200 || response.redirected) {
        void response.body?.cancel().catch(() => {})
        return 'uncertain'
      }
      const data: unknown = await abortable(limitedBody(response, deadline, 4096).json(), deadline)
      if (deadline.aborted || !current() || !(await abortable(source.verify(), deadline))) return 'uncertain'
      return !deadline.aborted && current() && reply.safeParse(data).success ? 'reported' : 'uncertain'
    } catch {
      return sent ? 'uncertain' : 'refused'
    } finally {
      pending.delete(vin)
    }
  }
}
