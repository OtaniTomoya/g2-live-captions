import { expect, it } from 'vitest'
import { proposals } from '../src/chesly-suggestions'
import { SettingsSchema } from '../src/config'

const settings = SettingsSchema.parse({})
const quote = '2027-04-30までに提出します'
const excerpt = { text: quote, self: true, edited: false, truncated: false }
const promise = { source: 1, kind: 'promise', title: '提出', quote, due: '2027-04-30' }
const parse = (item: unknown, source = excerpt, network = 'email') =>
  proposals(JSON.stringify({ suggestions: [item] }), [source], network, settings)
it('binds promises to the user across networks', () => {
  expect(parse(promise, excerpt, 'signal')).toEqual([promise])
  expect(parse(promise, { ...excerpt, self: false })).toBeNull()
})
it('binds requests to incoming messages, even outside email', () => {
  const text = '送付してください'
  const request = { ...promise, title: '送付', kind: 'request', due: null, quote: text }
  expect(parse(request, { ...excerpt, text, self: false }, 'signal')).toEqual([request])
  expect(parse(request, { ...excerpt, text }, 'signal')).toBeNull()
})
it('accepts deadline notices only in incoming mail', () => {
  const text = '提出期限は2027年4月30日'
  const mail = { ...promise, kind: 'deadline', quote: text }
  const source = { ...excerpt, self: false, text }
  expect(parse(mail, source)).toEqual([mail])
  expect(parse(mail, source, 'signal')).toBeNull()
  expect(parse(mail, { ...source, self: true })).toBeNull()
  expect(parse({ ...mail, due: null }, source)).toBeNull()
})
it.each([
  { source: 0 },
  { source: 2 },
  { source: 1.2 },
  { quote: ' ' },
  { quote: '提出した' },
  { quote: '提出します' },
  { due: '2027-04-31' },
  { due: '2027-04-29' },
  { extra: 'x' },
  { title: '\u200b' },
  { title: 'Authorization: Basic abc' },
])('rejects ungrounded or unsafe results %#', (patch) => expect(parse({ ...promise, ...patch })).toBeNull())
it.each(['2027-04-30 と 2027-05-01', '12027-04-30', '2027-04-301', '明日まで', '2027-04-30T15:00:00Z'])(
  'does not guess dates from %s',
  (text) => {
    expect(parse({ ...promise, quote: text }, { ...excerpt, text })).toBeNull()
  },
)
it('does not infer a due date from a partial quote of a larger date', () => {
  expect(parse({ ...promise, quote: '2027-04-30' }, { ...excerpt, text: '12027-04-301' })).toBeNull()
})
it('requires complete sources', () => expect(parse(promise, { ...excerpt, truncated: true })).toBeNull())
it('rejects extra, invalid and duplicate results', () => {
  for (const raw of [
    '[',
    JSON.stringify({ suggestions: [], extra: true }),
    JSON.stringify({ suggestions: [promise, promise] }),
    JSON.stringify({ suggestions: Array.from({ length: 6 }, (_, i) => ({ ...promise, title: String(i) })) }),
  ])
    expect(proposals(raw, [excerpt], 'email', settings)).toBeNull()
  expect(proposals('{"suggestions":[]}', [excerpt], 'email', settings)).toEqual([])
})
it('recognizes an explicit Japanese date followed by a clock time', () => {
  const text = '締切は2027年4月30日17時です'
  const item = { ...promise, quote: text }
  expect(parse(item, { ...excerpt, text })).toEqual([item])
})
it.each(['2027年5月2日17時', '2027-05-02T17:00:00Z'])('counts a revised deadline at %s as another date', (next) => {
  const text = '提出期限は2027-04-30から' + next + 'に延長します'
  expect(parse({ ...promise, quote: '提出期限は2027-04-30' }, { ...excerpt, text })).toBeNull()
})
it('rejects year zero which a date input cannot display', () => {
  const text = '0000-01-01'
  expect(parse({ ...promise, quote: text, due: text }, { ...excerpt, text })).toBeNull()
})
