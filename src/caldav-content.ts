import { escapeText, type ICalendar, parseAll, stringify, unescapeText } from '@sdxc/icalendar'
import { z } from 'zod'
import { backupCredential } from './backup-credential'
import { containsStoredKey, type Settings } from './config'
import { SECRET_FORMATS } from './secret-formats'
import { type SharedTask, validSharedTask } from './task-sync'

const utc = z.iso.datetime({ precision: 0 })
const fields = new Set([
  'UID',
  'DTSTAMP',
  'SUMMARY',
  'STATUS',
  'DUE',
  'COMPLETED',
  'PERCENT-COMPLETE',
  'DESCRIPTION',
  'PRIORITY',
  'CREATED',
  'LAST-MODIFIED',
  'SEQUENCE',
  'CLASS',
])
const compact = (date: string) => date.replace(/[-:]/g, '')
function time(text: string) {
  return (
    utc.safeParse(text.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z')).success &&
    text.length === 16
  )
}
function plain(property: ICalendar.Property) {
  return Object.keys(property.parameters).length === 0
}
// Only names and standardized tokens are case insensitive. Keep TEXT and UID exact.
function canonicalLine(line: string) {
  return line
    .replace(/^[a-z0-9-]+(?:;value=date)?(?=:)/i, (name) => name.toUpperCase())
    .replace(/^(BEGIN|END|STATUS|CALSCALE):[a-z-]+$/i, (token) => token.toUpperCase())
}
function taskContent(raw: string, settings: Settings) {
  if (
    settings.privateMode ||
    raw.length > 65536 ||
    new TextEncoder().encode(raw).length > 65536 ||
    /[\p{Cs}]/u.test(raw)
  )
    return null
  const result = parseAll(raw)
  if (result.status !== 'success' || result.data.length !== 1) return null
  const { calendar, warnings } = result.data[0]!
  const [todo] = calendar.components
  if (
    warnings.length ||
    !calendar.productId ||
    calendar.method !== undefined ||
    calendar.events.length ||
    calendar.timeZones.length ||
    calendar.components.length !== 1 ||
    todo?.name !== 'VTODO' ||
    todo.components.length ||
    calendar.properties.length > 1 ||
    calendar.properties.some((p) => p.name !== 'CALSCALE' || !/^GREGORIAN$/i.test(p.value) || !plain(p))
  )
    return null
  // The library normalizes repeated calendar headers. Require a lossless round trip
  // ignoring only property order, line endings and folding.
  const lines = (data: string) =>
    data
      .replace(/\r?\n[ \t]/g, '')
      .split(/\r?\n/)
      .filter(Boolean)
      .map(canonicalLine)
      .sort()
      .join('\n')
  if (lines(raw) !== lines(stringify(calendar))) return null
  const properties = new Map<string, string>()
  for (const p of todo.properties) {
    if (!fields.has(p.name) || properties.has(p.name)) return null
    if (
      p.name === 'DUE'
        ? Object.keys(p.parameters).length !== 1 ||
          p.parameters.VALUE?.length !== 1 ||
          !/^DATE$/i.test(p.parameters.VALUE[0] ?? '')
        : !plain(p)
    )
      return null
    properties.set(p.name, p.value)
  }
  const uid = properties.get('UID')
  const summary = properties.get('SUMMARY')
  const stamp = properties.get('DTSTAMP')
  if (
    !uid ||
    !/^[A-Za-z0-9_.@:-]{1,255}$/.test(uid) ||
    SECRET_FORMATS.some((re) => uid.search(re) >= 0) ||
    containsStoredKey(uid, settings) ||
    !summary ||
    !stamp ||
    !time(stamp)
  )
    return null
  const title = unescapeText(summary)
  if (escapeText(title) !== summary) return null
  const deadline = properties.get('DUE')
  if (deadline !== undefined && !/^\d{8}$/.test(deadline)) return null
  const due = deadline?.replace(/^(\d{4})(\d\d)(\d\d)$/, '$1-$2-$3') ?? null
  const status = properties.get('STATUS') ?? 'NEEDS-ACTION'
  const done = /^COMPLETED$/i.test(status)
  if (!done && (!/^NEEDS-ACTION$/i.test(status) || properties.has('COMPLETED'))) return null
  for (const key of ['CREATED', 'LAST-MODIFIED', 'COMPLETED'])
    if (properties.has(key) && !time(properties.get(key)!)) return null
  if (properties.has('PERCENT-COMPLETE') && properties.get('PERCENT-COMPLETE') !== (done ? '100' : '0')) return null
  if (properties.has('PRIORITY') && !/^[0-9]$/.test(properties.get('PRIORITY')!)) return null
  const classification = properties.get('CLASS')
  if (classification !== undefined && !/^[A-Za-z0-9-]+$/.test(classification)) return null
  const description = properties.get('DESCRIPTION')
  if (
    description !== undefined &&
    (/\p{Cc}/u.test(description.replaceAll('\t', '')) ||
      escapeText(unescapeText(description)) !== description.replace(/\\(\\|N)/g, (escaped) => escaped.toLowerCase()))
  )
    return null
  for (const text of [
    calendar.productId,
    calendar.name,
    calendar.url,
    calendar.description,
    properties.get('DESCRIPTION'),
    properties.get('CLASS'),
  ]) {
    if (text && (backupCredential(text, settings) || backupCredential(unescapeText(text), settings))) return null
  }
  const seq = properties.get('SEQUENCE') ?? '0'
  if (!/^\d{1,10}$/.test(seq) || Number(seq) > 2147483647) return null
  const value = { title, due, done }
  if (!validSharedTask(value, settings)) return null
  return { calendar, todo, sequence: Number(seq), item: { uid, value } }
}
export function readTodo(raw: string, settings: Settings) {
  try {
    return taskContent(raw, settings)?.item ?? null
  } catch {
    return null
  }
}
function encode(value: SharedTask, settings: Settings, now: Date, source?: string, uidForCreation?: string) {
  try {
    const shared = { title: value.title, due: value.due, done: value.done }
    if (settings.privateMode || !validSharedTask(shared, settings)) return null
    const base = source === undefined ? null : taskContent(source, settings)
    if (source !== undefined && !base) return null
    const stamp = compact(now.toISOString().replace(/\.\d{3}Z$/, 'Z'))
    const todo: ICalendar.Component = base?.todo ?? { name: 'VTODO', properties: [], components: [] }
    const calendar: ICalendar.Calendar = base?.calendar ?? {
      productId: '-//G2//Tasks//EN',
      events: [],
      timeZones: [],
      components: [todo],
      properties: [],
    }
    function set(name: string, text: string | null, parameters: ICalendar.Property['parameters'] = {}) {
      todo.properties = todo.properties.filter((p) => p.name !== name)
      if (text !== null) todo.properties.push({ name, value: text, parameters })
    }
    const uid = base?.item.uid ?? uidForCreation ?? crypto.randomUUID()
    set('UID', uid)
    set('DTSTAMP', stamp)
    set('LAST-MODIFIED', stamp)
    set('SEQUENCE', String(base ? base.sequence + 1 : 0))
    set('SUMMARY', escapeText(shared.title))
    set('DUE', shared.due ? compact(shared.due) : null, { VALUE: ['DATE'] })
    if (shared.done !== base?.item.value.done) {
      set('STATUS', shared.done ? 'COMPLETED' : 'NEEDS-ACTION')
      set('PERCENT-COMPLETE', shared.done ? '100' : '0')
      set('COMPLETED', shared.done ? stamp : null)
    }
    const raw = stringify(calendar)
    const check = readTodo(raw, settings)
    return check?.uid === uid && JSON.stringify(check.value) === JSON.stringify(shared) ? raw : null
  } catch {
    return null
  }
}
export function createTodo(value: SharedTask, settings: Settings, now: Date, remoteUid?: string) {
  if (remoteUid !== undefined && !/^[a-f0-9]{64}$/.test(remoteUid)) return null
  return encode(value, settings, now, undefined, remoteUid)
}
export function updateTodo(raw: string, value: SharedTask, settings: Settings, now: Date) {
  return encode(value, settings, now, raw)
}
