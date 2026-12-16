import { calculatePKCECodeChallenge, generateRandomCodeVerifier } from 'oauth4webapi'
import { z } from 'zod'
import { CALENDAR_SCOPE, containsAccess } from './calendar'
import { calendarEnvelope, newResetId, type Settings } from './config'
import { abortable } from './llm/client'
import { calendarOrigin } from './providers'
import { limitedBody } from './search'
import type { Env } from './ui/env'

type Connection = NonNullable<Settings['calendar']>
const startResponse = z.strictObject({
  code: z.string().regex(/^[A-HJ-NP-Z2-9]{12}$/),
  expires: z.number().int().positive(),
})
const accessResponse = z.strictObject({
  scope: z.literal(CALENDAR_SCOPE),
  access: z
    .string()
    .max(4096)
    .regex(/^[a-zA-Z0-9._~+/-]+=*$/),
  expiresIn: z.number().int().positive().max(86400),
  envelope: calendarEnvelope,
})
export const confirmation = z.string().regex(/^[A-HJ-NP-Z2-9]{8}$/)
const clock = () => ({ wall: Date.now(), tick: performance.now() })
function valid(start: ReturnType<typeof clock>, lifetime: number) {
  const wall = Date.now() - start.wall
  const tick = performance.now() - start.tick
  return wall >= 0 && tick >= 0 && Math.max(wall, tick) < lifetime
}
export function availableCalendar() {
  const target = calendarOrigin()
  const here = globalThis.origin
  if (target && here?.startsWith('https://') && here !== target && URL.canParse(here) && new URL(here).origin === here)
    return target
}
async function post(
  origin: string,
  path: 'start' | 'finish' | 'cancel' | 'refresh' | 'revoke',
  fields: Record<string, string>,
  caller?: AbortSignal,
) {
  if (!origin || origin !== availableCalendar() || caller?.aborted) throw new Error()
  const timeout = AbortSignal.timeout(15000)
  const signal = caller ? AbortSignal.any([timeout, caller]) : timeout
  const start = clock()
  try {
    const res = await abortable(
      fetch(origin + '/' + path, {
        method: 'POST',
        body: new URLSearchParams(fields),
        headers: { 'X-G2-Pair': '1' },
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        redirect: 'error',
        signal,
      }),
      signal,
    )
    if (res.status !== 200 || res.redirected) {
      void res.body?.cancel().catch(() => {})
      throw new Error()
    }
    const value: unknown = await abortable(limitedBody(res, signal, 16384).json(), signal)
    if (!valid(start, 15000) || signal.aborted || availableCalendar() !== origin) throw new Error()
    return value
  } catch {
    throw new Error('カレンダーに接続できませんでした。')
  }
}
export async function revokeCalendar(connection: Connection) {
  try {
    return z
      .strictObject({ revoked: z.literal(true) })
      .parse(await post(connection.origin, 'revoke', { envelope: connection.envelope })).revoked
  } catch {
    return false
  }
}
type Pairing = { code: string; verifier: string; origin: string; expires: number; start: ReturnType<typeof clock> }
function currentPair(p: Pairing) {
  return p.origin === availableCalendar() && Date.now() < p.expires && valid(p.start, 300000)
}

type Store = Env['store']
export class CalendarConnection {
  private pending: Pairing | undefined
  private busy = false
  private access: { record: Connection; value: string; fresh: () => boolean } | undefined
  private refreshing: Promise<void> | undefined
  private lifetime = new AbortController()
  constructor(private store: Store) {}
  get signal() {
    return this.lifetime.signal
  }
  private active() {
    return this.store.active() && !this.lifetime.signal.aborted
  }
  private check() {
    if (!this.active() || this.busy) throw new Error()
  }
  async begin(signal: AbortSignal) {
    this.check()
    const origin = availableCalendar()
    if (!origin || this.pending || this.store.get().settings.calendar) throw new Error()
    this.busy = true
    try {
      const verifier = generateRandomCodeVerifier()
      const challenge = await calculatePKCECodeChallenge(verifier)
      const start = clock()
      const active = AbortSignal.any([signal, this.lifetime.signal])
      const result = startResponse.parse(await post(origin, 'start', { challenge }, active))
      const p = { ...result, verifier, origin, start }
      if (!this.active() || active.aborted || !currentPair(p) || this.store.get().settings.calendar) throw new Error()
      this.pending = p
      return {
        code: p.code,
        remaining: () =>
          Math.min(
            p.expires - Date.now(),
            300000 - (Date.now() - start.wall),
            300000 - (performance.now() - start.tick),
          ),
        current: () => this.pending === p && currentPair(p),
      }
    } finally {
      this.busy = false
    }
  }
  cancel() {
    const p = this.pending
    this.pending = undefined
    if (p && currentPair(p)) void post(p.origin, 'cancel', { code: p.code, verifier: p.verifier }).catch(() => {})
  }
  async finish(value: string, signal: AbortSignal, committing: () => void) {
    this.check()
    const p = this.pending
    if (!p || !currentPair(p) || this.store.get().settings.calendar) throw new Error()
    const fields = { code: p.code, verifier: p.verifier, confirmation: confirmation.parse(value) }
    this.busy = true
    try {
      await this.exchange(p.origin, null, fields, signal, p, committing)
    } catch {
      this.cancel()
      throw new Error()
    } finally {
      this.pending = undefined
      this.busy = false
    }
  }
  private async exchange(
    origin: string,
    previous: Connection | null,
    fields: Record<string, string>,
    signal: AbortSignal,
    pair?: Pairing,
    committing?: () => void,
  ) {
    const started = clock()
    const active = AbortSignal.any([this.lifetime.signal, signal])
    const token = accessResponse.parse(await post(origin, previous ? 'refresh' : 'finish', fields, active))
    const record = { origin, generation: previous?.generation ?? newResetId(), envelope: token.envelope }
    const fresh = () => valid(started, token.expiresIn * 1000)
    const current = () => this.active() && !active.aborted && origin === availableCalendar()
    if (previous) await this.store.rotateCalendar(previous, record, current)
    else
      await this.store.update((s) => {
        if ((pair && (this.pending !== pair || !currentPair(pair))) || !current() || s.calendar !== previous)
          throw new Error()
        committing?.()
        return { ...s, calendar: record }
      })
    if (!current() || this.store.get().settings.calendar !== record) throw new Error()
    if (fresh()) this.access = { record, value: token.access, fresh }
  }
  private cached(record: Connection) {
    if (this.access?.record === record && this.access.fresh()) return this.access.value
  }
  async settleRenewal() {
    // The old caller may have stopped after a native write became irrevocable.
    // Only the next caller's own storage check can establish which record is usable.
    await this.refreshing?.catch(() => {})
  }
  validAccess(token: string) {
    const record = this.store.get().settings.calendar
    return !!record && this.active() && this.cached(record) === token
  }
  containsAccess(value: string) {
    return !!this.access && containsAccess(value, this.access.value)
  }
  rejectAccess() {
    this.access = undefined
  }
  async token(signal = this.lifetime.signal) {
    this.check()
    const record = this.store.get().settings.calendar
    if (!record || record.origin !== availableCalendar()) throw new Error()
    const value = this.cached(record)
    if (value) return value
    this.access = undefined
    this.refreshing ??= this.exchange(record.origin, record, { envelope: record.envelope }, signal).finally(() => {
      this.refreshing = undefined
    })
    await this.refreshing
    this.check()
    const saved = this.store.get().settings.calendar
    const renewed =
      saved && saved.generation === record.generation && saved.origin === availableCalendar() && this.cached(saved)
    if (!renewed) throw new Error()
    return renewed
  }
  readonly stopping = new EventTarget()
  stop() {
    this.stopping.dispatchEvent(new Event('stop'))
    this.lifetime.abort()
    this.access = undefined
    this.cancel()
  }
  private removing: Promise<boolean> | undefined
  get revocation() {
    return this.removing
  }
  async disconnect() {
    this.check()
    const operation = this.remove()
    this.removing = operation.then(
      (result) => result.revoked,
      () => false,
    )
    try {
      return await operation
    } finally {
      this.removing = undefined
    }
  }
  private async remove() {
    this.check()
    let record = this.store.get().settings.calendar
    if (!record) throw new Error()
    const original = record
    this.busy = true
    this.stop()
    try {
      await this.store.update((s) => {
        if (
          !this.store.active() ||
          s.calendar?.generation !== original.generation ||
          s.calendar.origin !== original.origin
        )
          throw new Error()
        record = s.calendar
        return { ...s, calendar: null }
      })
      const [revoked, cleared] = await Promise.all([
        revokeCalendar(record),
        this.store.db.meetings.clear().then(
          () => true,
          () => false,
        ),
      ])
      return { revoked, cleared }
    } finally {
      this.busy = false
      this.lifetime = new AbortController()
    }
  }
}
const clients = new WeakMap<Store, CalendarConnection>()
export function calendarClient(store: Store) {
  let client = clients.get(store)
  if (!client) {
    client = new CalendarConnection(store)
    clients.set(store, client)
  }
  return client
}
