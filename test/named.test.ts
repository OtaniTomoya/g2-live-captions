import { expect, it } from 'vitest'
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
