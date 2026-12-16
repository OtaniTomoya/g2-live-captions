import { expect, it } from 'vitest'
import { dedicatedSetting, settingsDraft } from '../src/settings-draft'
import { configured } from './helpers/ui'

const draft = (...changes: string[][]) =>
  settingsDraft(JSON.stringify({ changes: changes.map(([field, value]) => ({ field, value })) }), configured())
it('proposes a combined edit without changing active settings or replacing unrelated data', () => {
  const before = configured()
  const original = structuredClone(before)
  const plan = settingsDraft(
    JSON.stringify({
      changes: [
        { field: 'appearance', value: 'dark' },
        { field: 'cueHoldSec', value: '27' },
        { field: 'captionWidth', value: 'narrow' },
        { field: 'style', value: 'cards' },
        { field: 'hour12', value: 'true' },
      ],
    }),
    before,
  )
  expect(before).toEqual(original)
  expect(plan.apply(before)).toEqual({
    ...original,
    appearance: 'dark',
    display: { ...original.display, cueHoldSec: 27, captionWidth: 'narrow' },
    hub: { ...original.hub, style: 'cards', hour12: true },
  })
})
it.each([
  'privateMode',
  'debugLog',
  'lensOff',
  'activeLlmId',
  'mic',
  'liveLanguage',
  'dailyCalls',
  '__proto__',
  'constructor',
])('rejects all changes when %s is present', (field) => {
  expect(() => draft(['appearance', 'dark'], [field, 'true'])).toThrow()
})
it.each(['4', '121', '1e2', '0x10', '10.1', '5秒', ''])('does not silently default invalid seconds %s', (value) => {
  expect(() => draft(['cueHoldSec', value])).toThrow()
})
it('rejects duplicates, mutually incompatible options and unexpected fields', () => {
  expect(() => draft(['appearance', 'dark'], ['appearance', 'auto'])).toThrow()
  expect(() => draft(['style', 'plain'], ['dayFirst', 'true'])).toThrow()
  expect(() => draft(['clearAfterQuietSec', '7'])).toThrow()
  expect(() =>
    settingsDraft(JSON.stringify({ changes: [{ field: 'appearance', value: 'dark', debugLog: true }] }), configured()),
  ).toThrow()
})

it('rejects duplicate JSON members before accepting a value', () => {
  for (const raw of [
    '{"changes":[{"field":"appearance","value":"light","value":"dark"}]}',
    '{"changes":[],"changes":[{"field":"appearance","value":"dark"}]}',
  ])
    expect(() => settingsDraft(raw, configured())).toThrow()
})

it('distinguishes appearance transitions from conflicting choices', () => {
  for (const input of [
    'ライトからダークに変更',
    '外観を自動からライトに',
    'ダークにして字幕を自動で消して',
    'from dark to light',
  ])
    expect(dedicatedSetting(input), input).toBe(false)
  for (const input of [
    'ライトとダークの両方にして',
    '外観をダークと自動の両方にして',
    '自動とライトにして',
    'light or auto',
    '自動からライトとダークにして',
  ])
    expect(dedicatedSetting(input), input).toBe(true)
})
