import { expect, it } from 'vitest'
import { foreignLanguage } from '../src/translate/live'

it.each([
  { text: 'こんにちは。', tag: 'ja', selection: 'all', send: false },
  { text: 'APIの会議です。', tag: 'en', selection: 'all', send: false },
  { text: '東京', selection: 'all', send: false },
  { text: '1200', selection: 'all', send: false },
  { text: '…', tag: 'en', selection: 'en', send: false },
  { text: 'Hello.', tag: 'en', selection: 'en', send: true },
  { text: 'Bonjour.', tag: 'fr', selection: 'en', send: false },
  { text: '上海会议', tag: 'zh', selection: 'zh', send: true },
  { text: 'Bonjour.', selection: 'fr', send: false },
  { text: 'Hello.', tag: 'ja', selection: 'en', send: false },
  { text: 'Hello.', selection: 'en', pinned: 'en', send: true },
])('filters $text ($tag, $selection)', ({ text, tag, selection, pinned, send }) => {
  expect(Boolean(foreignLanguage({ text, ...(tag ? { language: tag } : {}) }, selection, pinned))).toBe(send)
})
