import { expect, it } from 'vitest'
import { parseSpeech } from '../src/stt/gemini-result'

const answer = { text: '今 日 は 晴 れ。', language: 'ja' }
const message = { role: 'assistant', refusal: null, content: JSON.stringify(answer) }
const choice = { finish_reason: 'stop', message }
it.each([
  {},
  null,
  { choices: [] },
  { choices: [choice, choice] },
  ...['length', 'content_filter', 'tool_calls', null].map((finish_reason) => ({
    choices: [{ ...choice, finish_reason }],
  })),
  ...[
    { role: 'tool' },
    { refusal: 'refused' },
    { function_call: {} },
    { tool_calls: [{}] },
    { content: null },
    { content: 'invalid' },
    ...[
      { ...answer, language: 'ja-JP' },
      { ...answer, text: 'x'.repeat(1025) },
      { ...answer, text: 'x\u0000y' },
      { ...answer, extra: true },
      { text: '' },
      { language: '' },
    ].map((body) => ({ content: JSON.stringify(body) })),
  ].map((fields) => ({ choices: [{ ...choice, message: { ...message, ...fields } }] })),
])('rejects unsafe or incomplete reply %#', (value) => {
  expect(() => parseSpeech(value)).toThrow()
})
it.each([
  [answer, { text: '今日は晴れ。', language: 'ja' }],
  [{ text: '  ', language: 'en' }, { text: '' }],
  [{ text: 'audio', language: '' }, { text: 'audio' }],
  [
    { text: 'Keep\nspacing', language: 'en' },
    { text: 'Keep spacing', language: 'en' },
  ],
])('normalizes valid reply %#', (body, result) => {
  expect(parseSpeech({ choices: [{ ...choice, message: { ...message, content: JSON.stringify(body) } }] })).toEqual(
    result,
  )
})
