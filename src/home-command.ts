import { z } from 'zod'
import { containsCredential, containsStoredKey } from './config'
import { choices, type Device } from './home-actions'
import { readHomeDevice } from './home-read'
import { abortable } from './llm/client'
import { homeOrigin } from './providers'

type Source = Parameters<typeof readHomeDevice>[0]
type Selection = { index: number; code?: string; temperature?: string }
export function payload(entity: string, device: Device, choice: Selection) {
  const option = choices(device)[choice.index]
  if (!option || !Number.isInteger(choice.index)) return
  const fields: Record<string, string | number> = { entity_id: entity }
  if (option.mode) fields.hvac_mode = option.mode
  if (option.service === 'set_temperature') {
    const hvac = device.climate
    if (!hvac || hvac.min_temp == null || hvac.max_temp == null) return
    const parsed = z
      .string()
      .max(8)
      .regex(/^-?\d+(?:\.\d{1,2})?$/)
      .pipe(z.coerce.number<string>().min(hvac.min_temp).max(hvac.max_temp))
      .safeParse(choice.temperature)
    if (!parsed.success || parsed.data === hvac.temperature) return
    if (hvac.target_temp_step) {
      const steps = (parsed.data - hvac.min_temp) / hvac.target_temp_step
      if (!Number.isFinite(steps) || Math.abs(steps - Math.round(steps)) > 0.00001) return
    }
    fields.temperature = parsed.data
  }
  if (option.code) {
    const code = choice.code
    if (
      !code ||
      code.length > 64 ||
      !code.trim() ||
      /[\p{Cc}]/u.test(code) ||
      (option.code === 'number' && !/^\d+$/.test(code))
    )
      return
    fields.code = code
  }
  return { service: option.service, fields }
}

// Bind a single-use confirmation to the snapshot obtained by this read.
export async function inspect(source: Source) {
  const { entity, revision, settings } = source
  const account = settings.home
  const read = await readHomeDevice(source)
  if ('error' in read) return read
  const snapshot = JSON.stringify(read.device)
  const initialPosition = read.device.position
  function unchanged(next: Device, index: number) {
    if (JSON.stringify(next) === snapshot) return true
    if (choices(next)[index]?.service !== 'stop_cover' || initialPosition == null || next.position == null) return false
    const advances = next.state === 'opening' ? next.position > initialPosition : next.position < initialPosition
    return advances && JSON.stringify({ ...next, position: initialPosition }) === snapshot
  }
  const started = performance.now()
  const date = Date.now()
  let used = false
  const current = () =>
    !source.signal.aborted &&
    source.current() &&
    source.entity === entity &&
    source.revision === revision &&
    source.settings === settings &&
    settings.home === account &&
    performance.now() - started < 60000 &&
    Date.now() >= date &&
    Date.now() - date < 60000
  async function send(choice: Selection) {
    if (used || !current()) return 'expired' as const
    used = true
    const again = await readHomeDevice(source)
    if (!current() || 'error' in again || !unchanged(again.device, choice.index)) return 'expired' as const
    const { verify } = source
    const command = payload(entity, again.device, choice)
    const saved = settings.home
    if (!command || !saved || saved.origin !== homeOrigin()) return 'invalid' as const
    const url = saved.origin + '/api/services/' + again.device.domain + '/' + command.service
    const body = JSON.stringify(command.fields)
    if (
      (choice.code && containsCredential(choice.code, settings)) ||
      containsStoredKey(url, settings) ||
      containsStoredKey(body, settings)
    )
      return 'invalid' as const
    const signal = AbortSignal.any([source.signal, AbortSignal.timeout(10000)])
    let dispatched = false
    try {
      if (
        !(await abortable(verify(), signal)) ||
        !current() ||
        signal.aborted ||
        settings.privateMode ||
        saved.origin !== homeOrigin()
      )
        return 'expired' as const
      dispatched = true
      const response = await abortable(
        fetch(url, {
          method: 'POST',
          redirect: 'error',
          credentials: 'omit',
          cache: 'no-store',
          referrerPolicy: 'no-referrer',
          headers: { Authorization: 'Bearer ' + saved.apiKey, 'Content-Type': 'application/json' },
          body,
          signal,
        }),
        signal,
      )
      void response.body?.cancel().catch(() => {})
      if (response.status !== 200 || response.redirected || !source.current() || signal.aborted)
        return 'uncertain' as const
      const observed = await readHomeDevice(source)
      return 'device' in observed ? observed.device : ('uncertain' as const)
    } catch {
      return dispatched ? ('uncertain' as const) : ('expired' as const)
    }
  }
  return { device: read.device, send }
}
