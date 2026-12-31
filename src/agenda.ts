import { CalendarError, type CalendarEvent, meetingContext, protectEvents, readPrimary } from './calendar'
import { availableCalendar, calendarClient } from './calendar-connection'
import { containsCredential, containsStoredKey, type Settings } from './config'
import { localDay, nextMidnight } from './db'
import { prepareCueText, sanitizeGlyphs, unsafeTranscript, webAnswerText, withoutWebLinks } from './glasses/text'
import { abortable } from './llm/client'
import type { Env } from './ui/env'

const sensitive = (settings: Settings) => (value: string) =>
  containsCredential(value, settings) ||
  containsStoredKey(value.replace(/[\s\p{Cf}\p{Variation_Selector}]/gu, ''), settings)
export function calendarGeneration(settings: Settings) {
  const record = settings.calendar
  return record && record.origin === availableCalendar() ? record.generation : undefined
}
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone
type Scope = { generation: string; day: string; zone: string; checked: number }
type Phase = 'off' | 'loading' | 'ready' | 'renewal' | 'permission' | 'network' | 'storage' | 'stopped'
export type Snapshot = { phase: Phase; events: readonly CalendarEvent[]; now: number }
const empty: Snapshot = { phase: 'off', events: [], now: 0 }

export const phoneLead = 180 * 60000
export const lensLead = 10 * 60000
export function upcoming(snapshot: Snapshot, now: number, lead: number) {
  if (snapshot.phase === 'ready')
    return snapshot.events.find((e) => !e.allDay && e.start > now && e.start - now <= lead)
}

// §97. One source shared by Today and the synchronous recording-start path.
export class Agenda {
  private env?: Env | undefined
  private scope: Scope | undefined
  private job: AbortController | undefined
  private binding: AbortController | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private state = empty
  private checkedSettings: Settings | undefined
  private listeners = new Set<() => void>()
  private suspended = false
  private exited = false
  private blocked = false
  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
  snapshot = () => (this.state.phase === 'ready' && !this.match(Date.now()) ? empty : this.state)
  private suggestion?: ((event: CalendarEvent) => boolean) | undefined
  suggest(check: (event: CalendarEvent) => boolean) {
    this.suggestion = check
    for (const fn of this.listeners) fn()
    return () => {
      if (this.suggestion !== check) return
      this.suggestion = undefined
      for (const fn of this.listeners) fn()
    }
  }
  hasSuggestion(event: CalendarEvent) {
    return this.suggestion?.(event) ?? false
  }
  private publish(phase: Phase, events: readonly CalendarEvent[] = []) {
    const settings = this.env?.store.get().settings
    if (phase === 'ready' && settings && settings !== this.checkedSettings) {
      events = protectEvents(events, sensitive(settings))
    }
    this.checkedSettings = phase === 'ready' ? settings : undefined
    this.state = { phase, events, now: Date.now() }
    for (const fn of this.listeners) fn()
  }
  private clear() {
    this.closeLens()
    clearTimeout(this.timer)
    this.job?.abort()
    this.job = undefined
    this.scope = undefined
  }
  private stop = (phase: Phase) => {
    this.clear()
    this.publish(phase)
  }
  private removing = () => {
    this.blocked = true
    this.stop('storage')
    this.env?.controller.recheckMeeting?.()
  }
  permitsMeeting() {
    return !this.blocked
  }
  private match(now: number) {
    const env = this.env
    const s = this.scope
    if (
      !env ||
      !s ||
      !env.store.active() ||
      s.generation !== calendarGeneration(env.store.get().settings) ||
      now < s.checked ||
      localDay(now) !== s.day ||
      zone() !== s.zone
    ) {
      this.scope = undefined
      return false
    }
    s.checked = now
    return true
  }
  dashboardStart(generation: string, now: number) {
    if (!generation || this.generation !== generation) return null
    const snapshot = this.snapshot()
    if (snapshot.phase !== 'ready' || snapshot.now > now || localDay(snapshot.now) !== localDay(now)) return null
    let first = Infinity
    for (const event of snapshot.events) {
      if (!event.allDay && event.start > now && event.start < first && localDay(event.start) === localDay(now))
        first = event.start
    }
    return Number.isFinite(first) ? first : null
  }
  context() {
    const now = Date.now()
    if (this.state.phase !== 'ready') return ''
    if (!this.match(now)) {
      this.sync()
      return ''
    }
    if (!this.env) return ''
    const text = meetingContext(this.state.events, now)
    const client = calendarClient(this.env.store)
    const unsafe = sensitive(this.env.store.get().settings)
    return [text, prepareCueText(text)].some((value) => client.containsAccess(value) || unsafe(value)) ? '' : text
  }
  private exit = () => {
    this.exited = true
    if (this.state.phase !== 'off') this.stop('stopped')
  }
  private hide = () => {
    this.suspended = true
    this.exit()
  }
  resume = () => {
    if (!this.suspended && this.env) this.wake()
  }
  private wake = () => {
    this.exited = false
    this.suspended = false
    if (this.env) this.bindExit(this.env)
    this.sync()
  }
  private sync = () => {
    const env = this.env
    if (!env || !env.store.active()) return
    const generation = calendarGeneration(env.store.get().settings)
    if (!generation) {
      this.blocked = false
      if (this.state.phase !== 'off') this.stop('off')
      return
    }
    if (this.blocked || this.suspended) return
    if (this.exited) {
      if (this.state.phase === 'off') this.publish('stopped')
      return
    }
    const now = Date.now()
    if (this.match(now)) {
      if (this.state.phase === 'ready') {
        if (this.state.now !== now || this.checkedSettings !== env.store.get().settings)
          this.publish('ready', this.state.events)
        this.schedule()
      }
      return
    }
    this.clear()
    if (document.hidden) {
      this.publish('stopped')
      return
    }
    this.publish('loading')
    // AppStore notifies inside the pairing write, before finish releases its lock.
    this.timer = setTimeout(this.refresh, 0)
  }
  private schedule() {
    clearTimeout(this.timer)
    const now = Date.now()
    const events = this.state.events
    const boundary = events.reduce((end, e) => {
      const next = Math.min(end, e.start > now ? e.start : Infinity, e.end > now ? e.end : Infinity)
      if (e.allDay) return next
      const lead = e.start - now
      return Math.min(next, lead > phoneLead ? e.start - phoneLead : lead > lensLead ? e.start - lensLead : Infinity)
    }, nextMidnight(now))
    this.timer = setTimeout(
      () => {
        if (this.match(Date.now())) {
          this.publish('ready', events)
          this.schedule()
        } else this.sync()
      },
      Math.max(1, Math.min(boundary - now, 60000)),
    )
  }
  bind(env: Env) {
    if (env.controller.demo) return
    this.env = env
    this.blocked = false
    this.exited = false
    this.suspended = false
    this.bindExit(env)
    const off = env.store.subscribe(this.sync)
    const lifetime = new AbortController()
    const options = { signal: lifetime.signal }
    calendarClient(env.store).stopping.addEventListener('stop', this.removing, options)
    window.addEventListener('pageshow', this.wake, options)
    window.addEventListener('pagehide', this.hide, options)
    document.addEventListener('visibilitychange', this.sync, options)
    this.sync()
    return () => {
      this.binding?.abort()
      lifetime.abort()
      off()
      this.env = undefined
      this.stop('off')
    }
  }
  private bindExit(env: Env) {
    this.binding?.abort()
    const binding = new AbortController()
    this.binding = binding
    env.controller.historySignal?.addEventListener('abort', this.exit, { signal: binding.signal })
  }
  refresh = async () => {
    const env = this.env
    if (!env || !env.store.active() || this.job || this.suspended || document.hidden) return
    const client = calendarClient(env.store)
    const exit = env.controller.historySignal
    if (client.signal.aborted || exit?.aborted) return this.exit()
    const record = env.store.get().settings.calendar
    if (!record || record.origin !== availableCalendar()) return
    this.clear()
    const now = Date.now()
    const date = new Date(now)
    const midnight = (offset: number) =>
      new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset).getTime()
    this.scope = { generation: record.generation, day: localDay(now), zone: zone(), checked: now }
    this.exited = false
    this.bindExit(env)
    const job = new AbortController()
    this.job = job
    const signal = AbortSignal.any([job.signal, client.signal, AbortSignal.timeout(30000)])
    this.publish('loading')
    const current = () => this.job === job && this.match(Date.now()) && !signal.aborted
    try {
      const result = await this.load(env, midnight(0), midnight(15), signal, current, 'agenda')
      if (this.job !== job) return
      if (result.phase === 'ready' && !current()) return this.stop('stopped')
      this.publish(result.phase, result.events)
      if (result.phase === 'ready') this.schedule()
    } finally {
      if (this.job === job) this.job = undefined
    }
  }
  private extra?: { from: number; to: number; job: AbortController; result: Snapshot; settings: Settings } | undefined
  closeLens() {
    this.extra?.job.abort()
    this.extra = undefined
  }
  title(event: CalendarEvent) {
    const env = this.env
    if (!env || !this.generation) return ''
    const formatted = sanitizeGlyphs(webAnswerText(sanitizeGlyphs(event.summary), []))
      .replace(/\s+/g, ' ')
      .trim()
    const title = withoutWebLinks(formatted, []).trim()
    if (
      !title ||
      withoutWebLinks(title, []) !== title ||
      unsafeTranscript(title, env.store.get().settings) ||
      calendarClient(env.store).containsAccess(title)
    )
      return '件名なし'
    return title
  }
  get generation() {
    const env = this.env
    return env?.store.active() && !this.blocked ? calendarGeneration(env.store.get().settings) : undefined
  }
  lens(from: number, to: number): Snapshot {
    const base = this.snapshot()
    const env = this.env
    if (!env || base.phase !== 'ready') {
      this.closeLens()
      return base
    }
    const now = new Date(base.now)
    const midnight = (n: number) => +new Date(now.getFullYear(), now.getMonth(), now.getDate() + n)
    if (from >= midnight(0) && to <= midnight(15)) {
      this.closeLens()
      return base
    }
    const previous = this.extra
    const settings = env.store.get().settings
    if (previous && from >= previous.from && to <= previous.to) {
      if (previous.settings !== settings) {
        previous.result = { ...previous.result, events: protectEvents(previous.result.events, sensitive(settings)) }
        previous.settings = settings
      }
      return previous.result
    }
    this.closeLens()
    const job = new AbortController()
    const extra = { from, to, job, result: { ...empty, phase: 'loading' } as Snapshot, settings }
    this.extra = extra
    const client = calendarClient(env.store)
    const signal = AbortSignal.any([job.signal, client.signal, AbortSignal.timeout(30000)])
    const current = () => this.extra === extra && this.match(Date.now()) && !signal.aborted
    const timer = setTimeout(async () => {
      const result = await this.load(env, from, to, signal, current, 'lens')
      if (this.extra !== extra) return
      extra.result = result.phase === 'ready' && !current() ? { ...empty, phase: 'stopped' } : result
      for (const fn of this.listeners) fn()
    }, 180)
    job.signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
    return extra.result
  }
  private async load(
    env: Env,
    from: number,
    to: number,
    signal: AbortSignal,
    current: () => boolean,
    purpose: 'agenda' | 'lens',
  ): Promise<Snapshot> {
    const client = calendarClient(env.store)
    let failure: Phase = 'storage'
    try {
      await abortable(client.settleRenewal(), signal)
      const saved = env.store.get().settings.calendar
      if (!current() || !saved || !(await abortable(env.store.verifyCalendar(saved), signal)) || !current())
        throw new Error()
      if (purpose === 'agenda') this.blocked = false
      failure = 'renewal'
      const token = await abortable(client.token(signal), signal)
      if (!current()) throw new Error()
      failure = 'network'
      const authorized = () => {
        if (!current()) return false
        if (client.validAccess(token)) return true
        failure = 'renewal'
        return false
      }
      const events = await readPrimary(
        token,
        from,
        to,
        signal,
        authorized,
        (text) => sensitive(env.store.get().settings)(text),
        purpose,
      )
      if (!authorized()) throw new Error()
      return { phase: 'ready', events, now: Date.now() }
    } catch (error) {
      if (!current()) return { ...empty, phase: signal.aborted ? failure : 'stopped' }
      if (error instanceof CalendarError && error.status === 401) client.rejectAccess()
      if (error instanceof CalendarError && (error.status === 401 || error.status === 403)) failure = 'permission'
      return { ...empty, phase: failure }
    }
  }
}
