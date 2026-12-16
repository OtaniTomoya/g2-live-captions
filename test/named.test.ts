import { expect, it, vi } from 'vitest'
import { parseSettings } from '../src/config'
import { brief, eligibleName } from '../src/cues/named'
import type { ParsedCue } from '../src/cues/prompts'
import { WebSpeech } from '../src/cues/web-answer'

function context() {
  const settings = parseSettings('')
  settings.search.enabled = true
  const web = new WebSpeech()
  web.configure(settings, 100, true)
  function say(text: string) {
    web.observe({ text, speaker: 'unknown', startMs: 100, endMs: 100, searchEpoch: web.epoch }, true)
  }
  return { web, say, settings }
}
const company: ParsedCue = {
  type: 'named',
  trigger: '青空工業',
  text: '説明',
  lookup: { kind: 'company', first: '', last: '' },
}
it.each([
  ['ジェーン・スミスが登壇', 'ジェーン・スミス', 'ジェーン', 'スミス', true],
  ['Jane・Smith', 'Jane・Smith', 'Jane', 'Smith', false],
  ['山田太郎さんが登壇', '山田太郎', '太郎', '山田', true],
  ['山田さんが登壇', '山田', '山', '田', false],
  ['山田太郎と申します', '山田太郎', '太郎', '山田', false],
  ['I am Jane Example', 'Jane Example', 'Jane', 'Example', false],
  ['Jane Example wrote it', 'Jane Example', 'Jane', 'Example', true],
  ['Jane Example wrote it', 'Jane', 'Jane', '', false],
] as const)('requires a full name in a single final %s %s', (text, trigger, first, last, accept) => {
  const { web, say } = context()
  say(text)
  expect(
    !!eligibleName({ ...company, trigger, lookup: { kind: 'person', first, last } }, web.candidates(100)!, 100),
  ).toBe(accept)
})
it('rejects composite, expired, unsafe and old generation terms', () => {
  const { web, say, settings } = context()
  say('青空')
  say('工業')
  expect(eligibleName(company, web.candidates(100)!, 100)).toBeUndefined()
  for (const trigger of ['example.invalid', 'test@example.invalid', '09012345678', 'example dot com', '社名さん']) {
    say(trigger)
    expect(eligibleName({ ...company, trigger }, web.candidates(100)!, 100)).toBeUndefined()
  }
  say('青空工業が出展')
  const w = web.candidates(100)!
  expect(eligibleName(company, w, 60100)).toBe('青空工業')
  expect(eligibleName(company, w, 60101)).toBeUndefined()
  web.configure(settings, 101, false)
  expect(eligibleName(company, w, 101)).toBeUndefined()
  web.configure(settings, 102, true)
  expect(web.candidates(102)).toBeUndefined()
})
it('bounds explanations after removing links and line breaks', () => {
  expect(brief('例\nです https://example.invalid')).toBe('例 です')
  expect(brief('語'.repeat(60))).toBe('語'.repeat(49) + '…')
})
it('keeps §41 manual speech including delayed finals across automatic opt-out and opt-in', () => {
  const { web, settings, say } = context()
  say('質問')
  const old = { searchEpoch: web.epoch, speaker: 'other' as const, startMs: 100, endMs: 100, text: '続き' }
  web.observe(old)
  web.configure(settings, 101, false)
  expect(web.snapshot(101)?.speech).toContain('質問')
  expect(web.snapshot(101)?.speech).toContain('続き')
  web.configure(settings, 102, true)
  web.observe(old, true)
  expect(web.snapshot(102)?.speech).toContain('続き')
  expect(web.candidates(102)).toBeUndefined()
  web.reset(103)
  web.observe(old, true)
  expect(web.snapshot(103)?.speech).toBe('')
})
it.each(['青空工業@example.invalid', 'https://example.invalid/青空工業', '連絡先は example＠青空工業.jp'])(
  'never extracts names from contacts %s',
  (text) => {
    const { web, say } = context()
    say(text)
    expect(eligibleName(company, web.candidates(100)!, 100)).toBeUndefined()
  },
)
it.each([
  ['青空工業 です', false],
  ['青空工業ですが、新製品を発表', true],
] as const)('distinguishes introductions %s', (text, ok) => {
  const { web, say } = context()
  say(text)
  expect(!!eligibleName(company, web.candidates(100)!, 100)).toBe(ok)
})
it.each([
  ['山田', '山田が遅れています'],
  ['山田太郎', '山田太郎部長です'],
  ['山田太郎', '山田太郎さんと相談'],
  ['John Smith of Acme lives in Springfield', 'John Smith of Acme lives in Springfield'],
  ['山田太郎の携帯は090の1234の5678', '山田太郎の携帯は090の1234の5678'],
  ['青葉台 3-12', '青葉台 3-12'],
  ['青空工業', '青空工業の田中です'],
])('rejects sensitive guesses classified as company %s %s', (trigger, text) => {
  const { say, web } = context()
  say(text)
  expect(eligibleName({ ...company, trigger }, web.candidates(100)!, 100)).toBeUndefined()
})
it('rejects a split introduction and contradictory structured fields', () => {
  const { say, web } = context()
  say('私の名前は')
  say('山田太郎')
  expect(
    eligibleName(
      { ...company, trigger: '山田太郎', lookup: { kind: 'person', first: '太郎', last: '山田' } },
      web.candidates(100)!,
      100,
    ),
  ).toBeUndefined()
  say('青空工業の展示会')
  expect(
    eligibleName({ ...company, lookup: { kind: 'company', first: '太郎', last: '山田' } }, web.candidates(100)!, 100),
  ).toBeUndefined()
})
it.each(['と申します', 'です。'])('rechecks a following introduction fragment %s', (rest) => {
  const { web, say } = context()
  say('山田太郎')
  say(rest)
  expect(
    eligibleName(
      { ...company, trigger: '山田太郎', lookup: { kind: 'person', first: '太郎', last: '山田' } },
      web.candidates(100)!,
      100,
    ),
  ).toBeUndefined()
})
it('rejects address suffixes without hyphens', () => {
  const { web, say } = context()
  say('住所は青葉台3丁目12番地')
  expect(eligibleName({ ...company, trigger: '青葉台3丁目12番地' }, web.candidates(100)!, 100)).toBeUndefined()
})
it('boots without Intl.Segmenter and leaves automatic lookup off', async () => {
  const original = Object.getOwnPropertyDescriptor(Intl, 'Segmenter')!
  try {
    vi.resetModules()
    Reflect.deleteProperty(Intl, 'Segmenter')
    const mod = await import('../src/cues/named')
    const { web, say } = context()
    say('青空工業の発表')
    expect(mod.eligibleName(company, web.candidates(100)!, 100)).toBeUndefined()
  } finally {
    Object.defineProperty(Intl, 'Segmenter', original)
    vi.resetModules()
  }
})

it.each([
  ['山田太郎の携帯は０００ー００００ー００００'],
  ['山田太郎に 000 0000 0000'],
  ['電話は山田太郎まで'],
  ['山田太郎のメールはこちら'],
  ['山田太郎のLINEを教えて'],
  ['山田太郎', '連絡先はこちら'],
  ['携帯の番号は', '山田太郎まで'],
  ['山田太郎の番号は000-', '0000-0000'],
  ['call John Smith at 000 0000'],
  ['John Smith mobile number'],
])('does not search a name in contact details %s', (...lines) => {
  const { web, say } = context()
  for (const line of lines) say(line)
  const [first, last, trigger] = lines.join('').includes('Smith')
    ? ['John', 'Smith', 'John Smith']
    : ['太郎', '山田', '山田太郎']
  expect(
    eligibleName({ ...company, trigger, lookup: { kind: 'person', first, last } }, web.candidates(100)!, 100),
  ).toBeUndefined()
})
it('uses adjacent self speech only to veto a lookup', () => {
  const { web, say } = context()
  say('山田太郎さんに連絡して')
  web.observe(
    { text: '番号は000の0000の0000', speaker: 'self', startMs: 100, endMs: 100, searchEpoch: web.epoch },
    true,
  )
  const w = web.candidates(100)!
  expect(w.lines).toHaveLength(1)
  expect(
    eligibleName({ ...company, trigger: '山田太郎', lookup: { kind: 'person', first: '太郎', last: '山田' } }, w, 100),
  ).toBeUndefined()
})
it('counts the separator of a delayed old final in the 400-character lookup window', () => {
  const { web, settings, say } = context()
  const old = web.epoch
  web.configure(settings, 100, false)
  web.configure(settings, 100, true)
  say('青空工業')
  // 9 role characters + 4 name + newline + 7 role characters + 380 = 401.
  web.observe({ text: '語'.repeat(380), speaker: 'other', startMs: 100, endMs: 100, searchEpoch: old }, true)
  expect(web.candidates(100)).toBeUndefined()
})
it('uses a preceding contact marker from before opt-in only as a local veto', () => {
  const { web, say, settings } = context()
  web.configure(settings, 100, false)
  say('連絡先は')
  web.configure(settings, 100, true)
  say('山田太郎が来ます')
  const w = web.candidates(100)!
  expect(w.lines).toHaveLength(1)
  expect(
    eligibleName({ ...company, trigger: '山田太郎', lookup: { kind: 'person', first: '太郎', last: '山田' } }, w, 100),
  ).toBeUndefined()
})
it('keeps the name at exactly 400 characters including a delayed final and separator', () => {
  const { web, settings, say } = context()
  const old = web.epoch
  web.configure(settings, 100, false)
  web.configure(settings, 100, true)
  say('青空工業')
  web.observe({ text: '語'.repeat(379), speaker: 'other', startMs: 100, endMs: 100, searchEpoch: old }, true)
  expect(web.candidates(100)?.lines.map((line) => line.text)).toEqual(['青空工業'])
})
