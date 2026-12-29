import { expect, it } from 'vitest'
import { createTodo, readTodo, updateTodo } from '../src/caldav-content'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'

const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const now = new Date('2028-02-29T09:01:02Z')
const value = { title: '原稿', due: '2028-02-29', done: false }
const source = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Example//EN',
  'CALSCALE:GREGORIAN',
  'BEGIN:VTODO',
  'UID:sample-1',
  'DTSTAMP:20260102T010203Z',
  'SUMMARY:原稿',
  'DUE;VALUE=DATE:20280229',
  'STATUS:NEEDS-ACTION',
  'PRIORITY:3',
  'DESCRIPTION:説明',
  'SEQUENCE:5',
  'END:VTODO',
  'END:VCALENDAR',
  '',
].join('\r\n')
const extra = (field: string) => source.replace('END:VTODO', field + '\r\nEND:VTODO')
it('keeps one civil task and never projects its description', () => {
  expect(readTodo(source, settings)).toEqual({ uid: 'sample-1', value })
  expect(readTodo(source.replace('STATUS:NEEDS-ACTION\r\n', ''), settings)?.value).toEqual(value)
})
it.each([
  'UID:other',
  'SUMMARY:other',
  'DUE;VALUE=DATE:20280229',
  'STATUS:COMPLETED',
  'PERCENT-COMPLETE:50',
  'PERCENT-COMPLETE:100',
  'COMPLETED:20260203T010203Z',
  'DURATION:P1D',
  'RRULE:FREQ=DAILY',
  'RECURRENCE-ID:20260203T010203Z',
  'RELATED-TO:other',
  'ATTACH:https://example.invalid',
  'ATTENDEE:mailto:a@example.invalid',
  'ORGANIZER:mailto:b@example.invalid',
  'BEGIN:VALARM\r\nACTION:DISPLAY\r\nEND:VALARM',
  'SEQUENCE:3',
])('excludes ambiguous or complex %s', (field) => {
  expect(readTodo(extra(field), settings)).toBeNull()
})
it.each([
  ['VERSION:2.0', 'VERSION:2.0\r\nVERSION:2.0'],
  ['PRODID:', 'PRODID:other\r\nPRODID:'],
  ['GREGORIAN', 'OTHER'],
  ['CALSCALE:GREGORIAN', 'METHOD:PUBLISH'],
  ['20280229', '20270229'],
  ['20260102', '20260230'],
  ['DUE;VALUE=DATE:20280229', 'DUE:20280229T230000Z'],
  ['NEEDS-ACTION', 'IN-PROCESS'],
  ['NEEDS-ACTION', 'CANCELLED'],
  ['SUMMARY:', 'SUMMARY;ALTREP="https://example.invalid":'],
  ['原稿', '原稿\\n2'],
  ['原稿', '原稿\\x'],
  ['原稿', 'a'.repeat(65536)],
  ['原稿', 'g2cal_' + 'A'.repeat(43)],
  ['sample-1', 'github_pat_' + 'A'.repeat(40)],
  ['END:VCALENDAR', 'BEGIN:VEVENT\r\nEND:VEVENT\r\nEND:VCALENDAR'],
])('refuses invalid %s', (from, to) => expect(readTodo(source.replace(from, to), settings)).toBeNull())
it('requires exactly one calendar and one task', () => {
  for (const text of ['', source + source, extra('END:VTODO\r\nBEGIN:VTODO'), source.slice(0, -20)])
    expect(readTodo(text, settings)).toBeNull()
})
it.each([true, false])('creates a folded UTF8 task done=%s', (done) => {
  const title = 'あ🌙'.repeat(100) + ',;\\終'
  const task = { title, due: null, done }
  const raw = createTodo({ ...task, ...{ category: '内緒' } }, settings, now)!
  expect(raw).not.toContain('内緒')
  expect(raw).toContain('DTSTAMP:20280229T090102Z')
  for (const line of raw.split('\r\n')) expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75)
  expect(readTodo(raw, settings)).toEqual({ uid: expect.any(String), value: task })
  expect(createTodo(task, settings, now)).not.toEqual(raw)
})
it('updates, completes and reopens without losing metadata or changing identity', () => {
  const completed = { title: '改訂', due: null, done: true }
  const raw = updateTodo(source, completed, settings, now)!
  for (const line of ['PRIORITY:3', 'DESCRIPTION:説明', 'SEQUENCE:6', 'COMPLETED:20280229T090102Z'])
    expect(raw).toContain(line)
  expect(readTodo(raw, settings)).toEqual({ uid: 'sample-1', value: completed })
  const reopened = updateTodo(raw, value, settings, now)!
  expect(reopened).not.toContain('COMPLETED')
  expect(readTodo(reopened, settings)).toEqual({ uid: 'sample-1', value })
})
it.each(['', '\r\nEND:VTODO', '\ud800', 'g2cal_' + 'A'.repeat(43)])('refuses unsafe outgoing text %s', (title) => {
  expect(createTodo({ ...value, title }, settings, now)).toBeNull()
  expect(updateTodo(source, { ...value, title }, settings, now)).toBeNull()
})
it('refuses private use and never rewrites ambiguous input', () => {
  const hidden = { ...settings, privateMode: true }
  expect(readTodo(source, hidden)).toBeNull()
  expect(createTodo(value, hidden, now)).toBeNull()
  expect(updateTodo(source, value, hidden, now)).toBeNull()
  expect(updateTodo(extra('SUMMARY:other'), value, settings, now)).toBeNull()
})
it('does not rewrite an existing completion timestamp for a title-only edit', () => {
  const done = extra('COMPLETED:20260101T000000Z').replace('NEEDS-ACTION', 'COMPLETED')
  const raw = updateTodo(done, { ...value, done: true, title: '校正' }, settings, now)!
  expect(raw).toContain('COMPLETED:20260101T000000Z')
  expect(raw).toContain('SEQUENCE:6')
  expect(raw).toContain('DUE;VALUE=DATE:20280229')
})
it('does not wrap the sequence on edit', () => {
  const max = source.replace('SEQUENCE:5', 'SEQUENCE:2147483647')
  expect(readTodo(max, settings)?.value).toEqual(value)
  expect(updateTodo(max, value, settings, now)).toBeNull()
})
it.each(['VERSION:2.0', 'PRODID:-//Example//EN'])('rejects even folded duplicate %s', (header) => {
  const raw = source.replace(header, header + '\r\n' + header.slice(0, 2) + '\r\n ' + header.slice(2))
  expect(readTodo(raw, settings)).toBeNull()
})
it.each(['PRIORITY:10', 'PRIORITY:-1', 'PRIORITY:', 'PRIORITY:bad'])('rejects invalid metadata %s', (field) => {
  const raw = source.replace('PRIORITY:3', field)
  expect(updateTodo(raw, value, settings, now)).toBeNull()
})
it('never echoes a credential in retained metadata during an edit', () => {
  const raw = source.replace('説明', 'g2cal_' + 'A'.repeat(43))
  expect(updateTodo(raw, value, settings, now)).toBeNull()
})
it('accepts case-insensitive names and tokens without changing case-sensitive text', () => {
  const input = source
    .replace('SUMMARY:原稿', 'summary:AbC')
    .replace('STATUS:NEEDS-ACTION', 'status:completed')
    .replace('DUE;VALUE=DATE', 'due;value=date')
    .replace('GREGORIAN', 'gregorian')
    .replaceAll('VTODO', 'vtodo')
  const expected = { uid: 'sample-1', value: { ...value, title: 'AbC', done: true } }
  expect(readTodo(input, settings)).toEqual(expected)
  expect(readTodo(updateTodo(input, expected.value, settings, now)!, settings)).toEqual(expected)
  expect(readTodo(input.replace('summary:', 'SUMMARY:abc\r\nsummary:'), settings)).toBeNull()
})
it('preserves an opaque URN as text across updates', () => {
  const uid = 'urn:uuid:' + crypto.randomUUID()
  const raw = source.replace('sample-1', uid)
  expect(readTodo(raw, settings)).toEqual({ uid, value })
  expect(updateTodo(raw, value, settings, now)).toContain('UID:' + uid)
})
it.each([extra('CLASS:bad value'), source.replace('説明', 'bad\\x')])('rejects malformed metadata %#', (raw) => {
  expect(readTodo(raw, settings)).toBeNull()
  expect(updateTodo(raw, value, settings, now)).toBeNull()
})
it('preserves escaped description text and a valid class', () => {
  const raw = extra('CLASS:PRIVATE').replace('説明', '説明\\N次の行\\,続き\\;終')
  expect(updateTodo(raw, value, settings, now)).toContain('説明\\N次の行\\,続き\\;終')
})
it.each([
  ['NEEDS-ACTION', 'NEEDſ-ACTION'],
  ['NEEDS-ACTION', 'NEEDS-ACTıON'],
  ['GREGORIAN', 'GREGORıAN'],
])('rejects non-ASCII enumeration %s as %s', (valid, invalid) => {
  const raw = source.replace(valid, invalid)
  expect(readTodo(raw, settings)).toBeNull()
  expect(updateTodo(raw, value, settings, now)).toBeNull()
})
