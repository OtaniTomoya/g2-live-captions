import { calculatePKCECodeChallenge, generateRandomCodeVerifier } from 'oauth4webapi'
import { z } from 'zod'
import { CALENDAR_SCOPE, containsAccess } from './calendar'
import { calendarEnvelope, newResetId, type Settings } from './config'
import { abortable } from './llm/client'
import { calendarOrigin, driveOrigin, oneDriveOrigin, tasksOrigin } from './providers'
import { limitedBody } from './search'
import type { Env } from './ui/env'

type Connection = NonNullable<Settings['calendar']>
const startResponse = z.strictObject({
  code: z.string().regex(/^[A-HJ-NP-Z2-9]{12}$/),
  expires: z.number().int().positive(),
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

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file'
export class OneDriveRenewalError extends Error {
  constructor(readonly reason: 'access' | 'rate' | 'unavailable') {
    super('OneDriveの連携を更新できませんでした。')
  }
}
export const ONEDRIVE_SCOPE = 'https://graph.microsoft.com/Files.ReadWrite.AppFolder'
export const TASKS_SCOPE = 'https://www.googleapis.com/auth/tasks'
function connection(service: 'calendar' | 'drive' | 'onedrive' | 'googleTasks') {
  const tasks = service === 'googleTasks'
  const microsoft = service === 'onedrive'
  const isDrive = service !== 'calendar'
  const destination = tasks ? tasksOrigin : microsoft ? oneDriveOrigin : isDrive ? driveOrigin : availableCalendar
  const accessResponse = z.strictObject({
    scope: z.literal(tasks ? TASKS_SCOPE : microsoft ? ONEDRIVE_SCOPE : isDrive ? DRIVE_SCOPE : CALENDAR_SCOPE),
    access: z
      .string()
      .max(4096)
      .regex(/^[a-zA-Z0-9._~+/-]+=*$/),
    expiresIn: z.number().int().positive().max(86400),
    envelope: calendarEnvelope,
  })
  async function post(
    origin: string,
    path: 'start' | 'finish' | 'cancel' | 'refresh' | 'revoke',
    fields: Record<string, string>,
    caller?: AbortSignal,
  ) {
    if (!origin || origin !== destination() || caller?.aborted) throw new Error()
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
        if (microsoft && path === 'refresh' && !res.redirected)
          throw new OneDriveRenewalError(
            res.status === 429 ? 'rate' : [401, 403].includes(res.status) ? 'access' : 'unavailable',
          )
        throw new Error()
      }
      const value: unknown = await abortable(limitedBody(res, signal, 16384).json(), signal)
      if (!valid(start, 15000) || signal.aborted || destination() !== origin) throw new Error()
      return value
    } catch (error) {
      if (microsoft && path === 'refresh')
        throw error instanceof OneDriveRenewalError ? error : new OneDriveRenewalError('unavailable')
      throw new Error(
        tasks
          ? 'Google Tasksに接続できませんでした。'
          : microsoft
            ? 'OneDriveに接続できませんでした。'
            : isDrive
              ? 'ドライブに接続できませんでした。'
              : 'カレンダーに接続できませんでした。',
      )
    }
  }
  async function revokeCalendar(connection: Connection) {
    if (microsoft) return false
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
    return p.origin === destination() && Date.now() < p.expires && valid(p.start, 300000)
  }

  type Store = Env['store']
  class CalendarConnection {
    private pending: Pairing | undefined
    private busy = false
    private access: { record: Connection; value: string; fresh: () => boolean } | undefined
    private refreshing: Promise<void> | undefined
    private lifetime = new AbortController()
    constructor(private store: Store) {
      if (isDrive) {
        let wasPrivate = store.get().settings.privateMode
        const unsubscribe = store.subscribe(() => {
          const next = store.get().settings.privateMode
          const cancel = next && !wasPrivate
          wasPrivate = next
          if (cancel && !this.lifetime.signal.aborted) {
            this.lifetime.abort()
            this.access = undefined
            this.cancel()
            this.lifetime = new AbortController()
          }
        })
        this.unsubscribe = unsubscribe
      }
    }
    private unsubscribe: (() => void) | undefined
    get signal() {
      return this.lifetime.signal
    }
    private active() {
      return this.store.active() && !this.lifetime.signal.aborted
    }
    private check() {
      if (!this.active() || this.busy) throw new Error()
    }
    private permitted() {
      return !isDrive || !this.store.get().settings.privateMode
    }
    async begin(signal: AbortSignal) {
      this.check()
      const origin = destination()
      if (!this.permitted() || !origin || this.pending || this.store.get().settings[service]) throw new Error()
      this.busy = true
      try {
        const initial = this.lifetime.signal
        const verifier = generateRandomCodeVerifier()
        const challenge = await calculatePKCECodeChallenge(verifier)
        const start = clock()
        if (!this.permitted()) throw new Error()
        const active = AbortSignal.any([signal, initial])
        const result = startResponse.parse(await post(origin, 'start', { challenge }, active))
        const p = { ...result, verifier, origin, start }
        if (
          !this.permitted() ||
          !this.active() ||
          active.aborted ||
          !currentPair(p) ||
          this.store.get().settings[service]
        )
          throw new Error()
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
      if (!this.permitted() || !p || !currentPair(p) || this.store.get().settings[service]) throw new Error()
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
      const current = () => this.permitted() && this.active() && !active.aborted && origin === destination()
      if (previous) await this.store.rotateCalendar(previous, record, current, service)
      else
        await this.store.update((s) => {
          if ((pair && (this.pending !== pair || !currentPair(pair))) || !current() || s[service] !== previous)
            throw new Error()
          committing?.()
          return { ...s, [service]: record }
        })
      if (tasks && !(await this.store.verifyCalendar(record, service))) throw new Error()
      if (!current() || this.store.get().settings[service] !== record) throw new Error()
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
      const record = this.store.get().settings[service]
      return this.permitted() && !!record && this.active() && this.cached(record) === token
    }
    containsAccess(value: string) {
      return !!this.access && containsAccess(value, this.access.value)
    }
    rejectAccess() {
      this.access = undefined
    }
    async token(signal = this.lifetime.signal) {
      this.check()
      const record = this.store.get().settings[service]
      if (!this.permitted() || !record || record.origin !== destination()) throw new Error()
      if (
        isDrive &&
        (!(await this.store.verifyCalendar(record, service)) ||
          signal.aborted ||
          !this.permitted() ||
          !this.active() ||
          this.busy)
      )
        throw new Error()
      const value = this.cached(record)
      if (value) return value
      this.access = undefined
      this.refreshing ??= this.exchange(record.origin, record, { envelope: record.envelope }, signal).finally(() => {
        this.refreshing = undefined
      })
      await this.refreshing
      this.check()
      const saved = this.store.get().settings[service]
      const renewed =
        saved && saved.generation === record.generation && saved.origin === destination() && this.cached(saved)
      if (!this.permitted() || !renewed) throw new Error()
      return renewed
    }
    readonly stopping = new EventTarget()
    stop(permanent = true) {
      if (permanent) this.unsubscribe?.()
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
      let record = this.store.get().settings[service]
      if (!record) throw new Error()
      const original = record
      this.busy = true
      this.stop(false)
      try {
        await this.store.update((s) => {
          if (
            !this.store.active() ||
            s[service]?.generation !== original.generation ||
            s[service].origin !== original.origin
          )
            throw new Error()
          record = s[service]
          return { ...s, [service]: null }
        })
        const [revoked, cleared] = await Promise.all([
          revokeCalendar(record),
          isDrive
            ? Promise.resolve(true)
            : this.store.db.meetings.clear().then(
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
  function calendarClient(store: Store) {
    let client = clients.get(store)
    if (!client) {
      client = new CalendarConnection(store)
      clients.set(store, client)
    }
    return client
  }

  return { client: calendarClient, revoke: revokeCalendar }
}
export const { client: calendarClient, revoke: revokeCalendar } = connection('calendar')
export const { client: oneDriveClient } = connection('onedrive')
export const { client: googleTasksClient, revoke: revokeGoogleTasks } = connection('googleTasks')
export const { client: driveClient, revoke: revokeDrive } = connection('drive')
