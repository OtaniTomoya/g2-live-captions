import { z } from 'zod'
import { unsafeExcerpt } from './chesly-ask'
import { mailRecord, type Settings } from './config'
import { digestKey, digestTitle, morningDay } from './digest-wire'
import { abortable } from './llm/client'
import { digestOrigin } from './providers'
import { limitedBody } from './search'

const endpoint = z.strictObject({ origin: mailRecord.shape.origin, apiKey: digestKey })
const binding = z.strictObject({
  pin: z
    .base64()
    .length(44)
    .regex(/[AEIMQUYcgkosw048]=$/),
  zone: z
    .string()
    .max(128)
    .regex(/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*$/)
    .refine((zone) => {
      try {
        new Intl.DateTimeFormat('en', { timeZone: zone })
        return true
      } catch {
        return false
      }
    }),
})
export const digestConnection = endpoint.extend(binding.shape)
const envelope = z.strictObject({ day: z.iso.date(), partial: z.boolean(), items: z.array(digestTitle).max(5) })
const answer = z.strictObject({ state: z.enum(['accepted', 'blocked', 'expired', 'unknown']) })
type Gate = {
  settings: Settings
  signal: AbortSignal
  current: () => boolean
  verify: () => Promise<boolean>
}
type State = z.infer<typeof answer>['state'] | 'skipped' | 'changed' | 'unavailable'
type Connection = z.infer<typeof digestConnection>
type Payload = z.infer<typeof envelope>

function transport(gate: Gate, service: z.infer<typeof endpoint>, payload?: Payload) {
  const { settings, current, verify } = gate
  const signal = AbortSignal.any([gate.signal, AbortSignal.timeout(10000)])
  const wall = Date.now(),
    tick = performance.now()
  const active = () => {
    const now = Date.now()
    return (
      !signal.aborted &&
      now >= wall &&
      now - wall < 10000 &&
      performance.now() - tick < 10000 &&
      current() &&
      !!settings.chesly &&
      !settings.privateMode &&
      service.origin === digestOrigin() &&
      !payload?.items.some((t) => unsafeExcerpt(t, settings))
    )
  }
  async function post(delivery?: { target: Connection; sent: () => void }, inspecting?: () => void) {
    if (!active() || !(await abortable(verify(), signal)) || !active()) throw Error()
    const body = new URLSearchParams({ action: 'inspect' })
    if (delivery && payload) {
      const now = Date.now()
      if (morningDay(delivery.target.zone, now) !== payload.day) throw Error()
      body.set('action', 'deliver')
      body.set('issued', String(now))
      body.set('pin', delivery.target.pin)
      body.set('day', payload.day)
      body.set('partial', payload.partial ? 'yes' : 'no')
      body.set('items', JSON.stringify(payload.items))
      delivery.sent()
    }
    inspecting?.()
    const res = await abortable(
      fetch(service.origin + '/digest', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + service.apiKey },
        body,
        signal,
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
      }),
      signal,
    )
    if (res.status !== 200 || res.redirected || !active()) {
      void res.body?.cancel().catch(() => {})
      throw Error()
    }
    const data: unknown = await abortable(limitedBody(res, signal, 1024).json(), signal)
    if (!active()) throw Error()
    return data
  }
  return { post, active }
}

export async function inspectDigest(gate: Gate, input: z.infer<typeof endpoint>) {
  try {
    const service = endpoint.parse(input)
    const { post, active } = transport(gate, service)
    const result = binding.parse(await post())
    if (active()) return result
  } catch {}
}

export async function deliverDigest(gate: Gate, input: Connection, data: Payload): Promise<State> {
  let sent = false
  let failure: State = 'skipped'
  try {
    const target = digestConnection.parse(input)
    const payload = envelope.parse(data)
    const { post, active } = transport(gate, target, payload)
    if (!active() || morningDay(target.zone, Date.now()) !== payload.day) return 'skipped'
    const found = binding.parse(
      await post(undefined, () => {
        failure = 'unavailable'
      }),
    )
    if (found.pin !== target.pin || found.zone !== target.zone) return 'changed'
    failure = 'skipped'
    const result = answer.parse(
      await post({
        target,
        sent: () => {
          sent = true
        },
      }),
    )
    return active() ? result.state : 'unknown'
  } catch {
    return sent ? 'unknown' : failure
  }
}
