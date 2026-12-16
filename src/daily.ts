import type { CalendarEvent } from './calendar'
import { nextMidnight } from './db'

type Span = { start: number; end: number }
export function remainingDay(events: readonly CalendarEvent[], now: number) {
  const midnight = nextMidnight(now)
  const remaining = events.filter((e) => e.end > now && e.start < midnight)
  const timed = remaining.filter((e) => !e.allDay)
  // Combine starts and ends at the same instant before changing the overlap count.
  const delta = new Map([
    [now, 0],
    [midnight, 0],
  ])
  for (const event of timed) {
    const start = Math.max(event.start, now),
      end = Math.min(event.end, midnight)
    delta.set(start, (delta.get(start) ?? 0) + 1)
    delta.set(end, (delta.get(end) ?? 0) - 1)
  }
  const gaps: Span[] = [],
    clashes: Span[] = []
  let start = now,
    active = 0
  for (const [end, change] of [...delta].sort(([a], [b]) => a - b)) {
    if (start < end && active !== 1) {
      const list = active === 0 ? gaps : clashes
      const last = list.at(-1)
      if (last?.end === start) last.end = end
      else list.push({ start, end })
    }
    active += change
    start = end
  }
  return { remaining, timed: timed.length, allDay: remaining.length - timed.length, gaps, clashes }
}
export function dayClock(now: number) {
  const midnight = nextMidnight(now)
  const first = new Date(now)
  first.setHours(0, 0, 0, 0)
  const shift = first.getTimezoneOffset() !== new Date(midnight).getTimezoneOffset()
  const options: Intl.DateTimeFormatOptions = {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    ...(shift && { timeZoneName: 'shortOffset' }),
  }
  const minutes = new Intl.DateTimeFormat('ja-JP', options)
  const seconds = new Intl.DateTimeFormat('ja-JP', { ...options, second: '2-digit' })
  return (at: number) =>
    at === midnight && !shift ? '24:00' : (at === midnight ? '翌日 ' : '') + (at % 60000 ? seconds : minutes).format(at)
}
