import { z } from 'zod'
import { abortable } from './llm/client'
import { limitedBody } from './search'

export const CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.events.owned.readonly'
const endpoint = 'https://www.googleapis.com/calendar/v3/calendars/primary/events'
const fields =
  'nextPageToken,items(status,summary,start(date,dateTime),end(date,dateTime),location,description,attendees(displayName),attendeesOmitted)'
const instant = z.union([
  z.strictObject({ date: z.iso.date() }),
  z.strictObject({ dateTime: z.iso.datetime({ offset: true }) }),
])
const event = z.object({
  status: z.enum(['confirmed', 'tentative']).optional(),
  start: instant,
  end: instant,
  summary: z.string().optional(),
  description: z.string().optional(),
  location: z.string().optional(),
  attendeesOmitted: z.literal(false).optional(),
  attendees: z.array(z.object({ displayName: z.string().optional() })).default([]),
})
const page = z.object({
  nextPageToken: z.string().min(1).max(4096).optional(),
  items: z.array(z.union([z.object({ status: z.literal('cancelled') }), event])).max(250),
})
export interface CalendarEvent {
  readonly start: number
  readonly end: number
  readonly allDay: boolean
  readonly summary: string
  readonly description: string
  readonly location: string
  readonly attendeeCount: number
}
// Attendee names are not part of the serializable agenda, even when an item is cloned.
const names = new WeakMap<CalendarEvent, string>()
function field(raw: string | undefined, max: number) {
  if (!raw || raw.normalize('NFKC').includes('@')) return ''
  return Array.from(raw.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ').trim())
    .slice(0, max)
    .join('')
}
function millis(value: z.infer<typeof instant>) {
  return Date.parse('date' in value ? value.date + 'T00:00:00' : value.dateTime)
}
function project(item: z.infer<typeof event>): CalendarEvent {
  const start = millis(item.start)
  const end = millis(item.end)
  const allDay = 'date' in item.start
  if (allDay !== 'date' in item.end || !(end > start)) throw new Error()
  const entry = {
    start,
    end,
    allDay,
    summary: field(item.summary, 1000),
    description: field(item.description, 1000),
    location: field(item.location, 500),
    attendeeCount: item.attendees.length,
  }
  names.set(
    entry,
    field(
      item.attendees
        .map((a) => field(a.displayName, 200))
        .filter(Boolean)
        .join('、'),
      1000,
    ),
  )
  return Object.freeze(entry)
}
export function meetingContext(events: readonly CalendarEvent[], now: number) {
  const selected = events.find((e) => e.end > now && e.start <= now + 600000)
  if (!selected) return ''
  return Array.from([selected.summary, selected.description, names.get(selected)].filter(Boolean).join('\n'))
    .slice(0, 1000)
    .join('')
}
export class CalendarError extends Error {
  constructor(readonly status: number) {
    super('calendar')
  }
}
// §13a: no configurable origin or calendar identifier. Do not forward raw failures.
export async function readPrimary(
  token: string,
  from: number,
  to: number,
  caller: AbortSignal,
): Promise<readonly CalendarEvent[]> {
  const signal = AbortSignal.any([caller, AbortSignal.timeout(10000)])
  try {
    if (
      !/^[a-zA-Z0-9._~+/-]+=*$/.test(token) ||
      !Number.isSafeInteger(from) ||
      !Number.isSafeInteger(to) ||
      to <= from ||
      to - from > 43 * 86400000
    )
      throw new Error()
    const params = new URLSearchParams({
      fields,
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: '250',
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      timeMin: new Date(Math.floor(from / 1000) * 1000).toISOString(),
      timeMax: new Date(Math.ceil(to / 1000) * 1000).toISOString(),
    })
    const seen = new Set<string>()
    const events: CalendarEvent[] = []
    for (let i = 0; i < 10; i++) {
      signal.throwIfAborted()
      const response = await abortable(
        fetch(endpoint + '?' + params, {
          headers: { Authorization: 'Bearer ' + token },
          signal,
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          cache: 'no-store',
        }),
        signal,
      )
      if (!response.ok) {
        void response.body?.cancel().catch(() => {})
        throw new CalendarError(response.status)
      }
      const data = page.parse(await abortable(limitedBody(response, signal).json(), signal))
      signal.throwIfAborted()
      for (const item of data.items) {
        if (item.status === 'cancelled') continue
        const entry = project(item)
        if (entry.start < to && entry.end > from) events.push(entry)
      }
      if (!data.nextPageToken) return events.sort((a, b) => a.start - b.start)
      if (seen.has(data.nextPageToken)) throw new Error()
      seen.add(data.nextPageToken)
      params.set('pageToken', data.nextPageToken)
    }
    throw new Error()
  } catch (error) {
    if (caller.aborted) throw new DOMException('', 'AbortError')
    if (signal.aborted) throw new DOMException('', 'TimeoutError')
    throw error instanceof CalendarError ? error : new CalendarError(0)
  }
}
