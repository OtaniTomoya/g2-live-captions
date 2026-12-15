import { expect, it } from 'vitest'
import { removeFillers } from '../src/transcript/cleanup'
import cases from './cleanup-cases.json'

it.each(cases)('suggests only delimited hesitations in %s', (text, expected) => {
  expect(removeFillers(text!, true)?.text ?? null).toBe(expected)
})
it('counts repeated isolated fillers and preserves the surrounding text', () => {
  expect(removeFillers('📎、えっと、えーと、10人。')).toEqual({ text: '📎、10人。', count: 2 })
})
it.each(['Um, uh.', 'um, えっと', 'えーと、um,'])(
  'does not reduce a filler-only turn to another hesitation %s',
  (text) => {
    expect(removeFillers(text, true)).toBeNull()
  },
)
it.each(['um, dois, três', 'Er zog um, weil es Zeit war', 'Quero só um, obrigado', 'I uh agree.'])(
  'does not assume English in %s',
  (text) => {
    expect(removeFillers(text)).toBeNull()
  },
)
it('removes a trailing comma-delimited um when English is included', () => {
  expect(removeFillers('OK, um,', true)?.text).toBe('OK')
})
