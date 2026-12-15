import { expect, it } from 'vitest'
import { removeFillers } from '../src/transcript/cleanup'
import cases from './cleanup-cases.json'

it.each(cases)('suggests only delimited hesitations in %s', (text, expected) => {
  expect(removeFillers(text!)?.text ?? null).toBe(expected)
})
it('counts repeated isolated fillers and preserves the surrounding text', () => {
  expect(removeFillers('📎、えっと、えーと、10人。')).toEqual({ text: '📎、10人。', count: 2 })
})
