import { z } from 'zod'
import { prepareCueText } from './glasses/text'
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
const names = new WeakMap<CalendarEvent, string[]>()
const alteredNames = new WeakMap<CalendarEvent, Set<string>>()
const blockedNotes = new WeakSet<CalendarEvent>()
type Sensitive = (text: string) => boolean
function field(raw: string | undefined, max: number, sensitive: Sensitive) {
  if (!raw) return ''
  if (raw.includes('&')) {
    if (sensitive(raw)) return ''
    const template = document.createElement('template')
    template.innerHTML = raw.replaceAll('<', '&lt;')
    raw = template.content.textContent ?? ''
  }
  if (sensitive(raw) || /@|mailto:|&(?:#|[a-z]+;)|%[0-9a-f]{2}/i.test(raw.normalize('NFKC'))) return ''
  return Array.from(raw.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ').trim())
    .slice(0, max)
    .join('')
}
function millis(value: z.infer<typeof instant>) {
  return Date.parse('date' in value ? value.date + 'T00:00:00' : value.dateTime)
}
function project(item: z.infer<typeof event>, sensitive: Sensitive): CalendarEvent {
  const start = millis(item.start)
  const end = millis(item.end)
  const allDay = 'date' in item.start
  if (allDay !== 'date' in item.end || !(end > start)) throw new Error()
  const entry = {
    start,
    end,
    allDay,
    summary: field(item.summary, 1000, sensitive),
    description: field(item.description, 1000, sensitive),
    location: field(item.location, 500, sensitive),
    attendeeCount: item.attendees.length,
  }
  const altered = new Set<string>()
  const people = item.attendees
    .map(({ displayName }) => {
      const name = field(displayName, 200, sensitive)
      if (name && displayName && (/[\p{Cc}\p{Cf}]/u.test(displayName) || displayName.trim() !== name))
        altered.add(name.normalize('NFC'))
      return name
    })
    .filter(Boolean)
  if (altered.size) alteredNames.set(entry, altered)
  names.set(entry, people)
  const note = noteText(entry)
  if (sensitive(note) || sensitive(prepareCueText(note))) blockedNotes.add(entry)
  return Object.freeze(entry)
}
export function containsAccess(value: string, token: string) {
  return value.includes(token) || value.replace(/[\s\p{Cf}\p{Variation_Selector}]/gu, '').includes(token)
}
export function protectEvents(events: readonly CalendarEvent[], sensitive: Sensitive) {
  const safe = (value: string) => (value && sensitive(value) ? '' : value)
  return events.map((e) => {
    const entry = Object.freeze({
      ...e,
      summary: safe(e.summary),
      location: safe(e.location),
      description: safe(e.description),
    })
    names.set(
      entry,
      (names.get(e) ?? []).filter((name) => !sensitive(name)),
    )
    const altered = alteredNames.get(e)
    if (altered) alteredNames.set(entry, altered)
    if (blockedNotes.has(e)) blockedNotes.add(entry)
    return entry
  })
}
export function eligibleMeetingLabel(label: string) {
  return (
    Array.from(label).length <= 200 &&
    !/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(label) &&
    !/@|mailto:|&(?:#|[a-z]+;)|%[0-9a-f]{2}/i.test(label.normalize('NFKC')) &&
    (label.normalize('NFC').match(/\p{L}/gu)?.length ?? 0) >= 2
  )
}
// §295 Never return attendee data to the reader.
export function uniqueAttendee(event: CalendarEvent, label: string) {
  const key = label.trim().normalize('NFC')
  if (alteredNames.get(event)?.has(key) || blockedNotes.has(event) || !eligibleMeetingLabel(label)) return false
  return names.get(event)?.filter((name) => name.normalize('NFC') === key).length === 1
}
export function meetingContext(events: readonly CalendarEvent[], now: number) {
  const selected = events.find((e) => e.end > now && e.start <= now + 600000)
  return selected && !blockedNotes.has(selected) ? noteText(selected) : ''
}
function noteText(selected: CalendarEvent) {
  return Array.from(
    [selected.summary, selected.description, names.get(selected)?.join('、')].filter(Boolean).join('\n'),
  )
    .slice(0, 1000)
    .join('')
}
export class CalendarError extends Error {
  constructor(readonly status: number) {
    super('calendar')
  }
}
// Google filters all-day events in the calendar zone. Cover UTC+14 ends and UTC-12 starts.
function dayEdge(ms: number, hour: number) {
  const d = new Date(ms)
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), hour)
}
// §13a: no configurable origin or calendar identifier. Do not forward raw failures.
export async function readPrimary(
  token: string,
  from: number,
  to: number,
  caller: AbortSignal,
  valid: () => boolean = () => true,
  sensitive: Sensitive = () => false,
  purpose: 'agenda' | 'lens' = 'agenda',
): Promise<readonly CalendarEvent[]> {
  const signal = AbortSignal.any([caller, AbortSignal.timeout(10000)])
  const wall = Date.now()
  const tick = performance.now()
  const expired = () => signal.aborted || Date.now() - wall >= 10000 || performance.now() - tick >= 10000
  function check() {
    if (expired() || !valid()) throw new Error()
  }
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
      fields:
        purpose === 'lens' ? 'nextPageToken,items(status,summary,start(date,dateTime),end(date,dateTime))' : fields,
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: '250',
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      timeMin: new Date(Math.min(Math.floor(from / 1000) * 1000, dayEdge(from, 10) - 1000)).toISOString(),
      timeMax: new Date(Math.max(Math.ceil(to / 1000) * 1000, dayEdge(to - 1, 12) + 1000)).toISOString(),
    })
    const seen = new Set<string>()
    const events: CalendarEvent[] = []
    for (let i = 0; i < 10; i++) {
      check()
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
      check()
      for (const item of data.items) {
        if (item.status === 'cancelled') continue
        const entry = project(
          purpose === 'lens' ? { start: item.start, end: item.end, summary: item.summary, attendees: [] } : item,
          (value) => containsAccess(value, token) || sensitive(value),
        )
        if (entry.start < to && entry.end > from) events.push(entry)
      }
      if (!data.nextPageToken) {
        events.sort((a, b) => a.start - b.start)
        check()
        return events
      }
      if (seen.has(data.nextPageToken)) throw new Error()
      seen.add(data.nextPageToken)
      params.set('pageToken', data.nextPageToken)
    }
    throw new Error()
  } catch (error) {
    if (caller.aborted) throw new DOMException('', 'AbortError')
    if (expired()) throw new DOMException('', 'TimeoutError')
    throw error instanceof CalendarError ? error : new CalendarError(0)
  }
}
