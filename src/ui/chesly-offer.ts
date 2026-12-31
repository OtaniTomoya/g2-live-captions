import { liveQuery } from 'dexie'
import { type Agenda, lensLead, phoneLead, type Snapshot, upcoming } from '../agenda'
import { type CalendarEvent, eligibleMeetingLabel, uniqueAttendee } from '../calendar'
import { type Chat, intactLabel } from '../chesly-messages'
import { currentInbox } from './chesly-grant'
import { dailyIdle } from './chesly-schedule'
import type { Env } from './env'

export function nextMeeting(snapshot: Snapshot, now: number, lead: number) {
  const event = upcoming(snapshot, now, lead)
  if (event && snapshot.now <= now && !snapshot.events.some((e) => e !== event && !e.allDay && e.start === event.start))
    return event
}
export function possiblePeers(rows: Chat[], now: number) {
  return rows.filter(
    (c) =>
      c.type === 'dm' &&
      c.name &&
      eligibleMeetingLabel(c.name) &&
      intactLabel(c) &&
      c.last_message_at &&
      Date.parse(c.last_message_at) <= now &&
      rows.filter((other) => other.name?.normalize('NFC') === c.name?.normalize('NFC')).length === 1,
  )
}
const stops = new WeakMap<Agenda, () => void>()
export const continuing = (agenda: Agenda) => stops.has(agenda)
export function cancelOffer(agenda: Agenda) {
  stops.get(agenda)?.()
}

export function continueOffer(env: Env, agenda: Agenda, rows: Chat[], target: CalendarEvent) {
  const now = Date.now()
  const event = nextMeeting(agenda.snapshot(), now, phoneLead)
  if (event !== target || !agenda.generation || continuing(agenda)) return false
  const labels = possiblePeers(rows, now).map((c) => c.name!)
  if (!labels.length) return false
  return follow(env, agenda, new WeakSet([event]), labels, now)
}

function follow(env: Env, agenda: Agenda, target: WeakSet<object>, labels: string[], started: number) {
  const { controller, store, translate } = env
  const settings = store.get().settings
  const lifetime = new AbortController()
  const signal = lifetime.signal
  let last = started
  const valid = () => {
    const now = Date.now()
    if (
      signal.aborted ||
      now < last ||
      now - started >= phoneLead ||
      document.hidden ||
      controller.demo ||
      controller.historySignal?.aborted ||
      controller.playbackSignal?.aborted ||
      settings !== store.get().settings ||
      !settings.chesly ||
      settings.privateMode ||
      !dailyIdle(env)
    )
      return false
    last = now
    const event = nextMeeting(agenda.snapshot(), now, phoneLead)
    return !!event && target.has(event)
  }
  if (!valid()) return false
  let release: (() => void) | undefined
  function stop() {
    if (signal.aborted) return
    lifetime.abort()
    labels.length = 0
    stops.delete(agenda)
    off()
    detach?.()
    unsubscribe()
    unbind()
    watch.unsubscribe()
    window.clearTimeout(timer)
    release?.()
  }
  const check = () => {
    if (!valid()) stop()
  }
  const off = controller.subscribe(check)
  const detach = translate?.subscribe(check)
  const unsubscribe = store.subscribe(check)
  const unbind = agenda.subscribe(check)
  const timer = window.setTimeout(stop, phoneLead)
  const watch = liveQuery(() => currentInbox(store.db, settings, null)).subscribe({
    next: (ok) => {
      if (!ok) stop()
    },
    error: stop,
  })
  window.addEventListener('pagehide', stop, { signal })
  document.addEventListener('visibilitychange', stop, { signal })
  controller.historySignal?.addEventListener('abort', stop, { signal })
  controller.playbackSignal?.addEventListener('abort', stop, { signal })
  stops.set(agenda, stop)
  release = agenda.suggest(
    (event) =>
      valid() &&
      target.has(event) &&
      event.start - Date.now() <= lensLead &&
      labels.some((label) => uniqueAttendee(event, label)),
  )
  if (signal.aborted) release()
  return !signal.aborted
}
