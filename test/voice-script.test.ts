import { expect, it } from 'vitest'
import { parseSettings } from '../src/config'
import { fits, sanitizeGlyphs, unsafeTranscript } from '../src/glasses/text'
import { indexScript, ReadingPosition } from '../src/voice-script'

it.each([
  '次の説明です。新しい資料を読みます。',
  'Take the next train then change at the station.',
  '오늘은 날씨가 아주 좋습니다.',
  'नमस्ते दुनिया आज आपका स्वागत है।',
  '𠮷田の資料を開きます。',
  'Re\u0301sume\u0301 de clôture, voilà.',
])('§107 follows original words across display rows %s', (phrase) => {
  const script = indexScript(phrase + '\n次の行')
  const cursor = new ReadingPosition(script)
  cursor.hear(phrase, 'self', 1)
  expect(cursor.line).toBe(script.rows.length - 1)
  expect(script.rows.every((row) => fits('▶ ' + row, 568))).toBe(true)
})
it('§107 joins fragments but holds on speaker changes, breaks, interruptions and late results', () => {
  const cursor = new ReadingPosition(indexScript('年度末に報告します。\n最後のご案内です。'))
  cursor.hear('年度末に', 'self', 0)
  cursor.hear('報告します', 'self', 2500)
  cursor.hear('年度末に', 'self', 2700)
  cursor.hear('報告します', 'unknown', 2800)
  cursor.hear('年度末に報告します', 'other', 2900)
  cursor.hear('年度末に報告します', 'self', 2850)
  cursor.hear('年度末に', 'self', 3100)
  cursor.interrupt()
  cursor.hear('報告します', 'self', 3200)
  expect(cursor.line).toBe(0)
  cursor.hear('年度末に', 'self', 3300)
  cursor.hear('報告します', 'self', 3500)
  expect(cursor.line).toBe(1)
})
it('§107 holds on a repeated quote, honors explicit alignment and never rewinds automatically', () => {
  const line = '以上で説明を終わります'
  const cursor = new ReadingPosition(indexScript([line, line, '次の章です'].join('\n')))
  cursor.hear('質問です' + line, 'unknown', 0)
  expect(cursor.line).toBe(0)
  cursor.select(1)
  cursor.hear(line, 'self', 1)
  expect(cursor.line).toBe(2)
  cursor.hear(line, 'self', 2)
  expect(cursor.line).toBe(2)
})
it('§107 rejects distant matches and resumes after realignment', () => {
  const line = '年末までに最終報告をお届けします'
  const cursor = new ReadingPosition(indexScript('前'.repeat(300) + '\n' + line + '\n結び'))
  cursor.hear(line, 'unknown', 1)
  expect(cursor.line).toBe(0)
  cursor.select(cursor.script.rows.length - 2)
  cursor.hear(line, 'unknown', 2)
  expect(cursor.line).toBe(cursor.script.rows.length - 1)
})
it('§107 measures silence before a long second fragment, not the duration of that fragment', () => {
  const cursor = new ReadingPosition(indexScript('年度末に報告します。\n次の予定です。'))
  cursor.hear('年度末に', 'self', 1000, 0)
  cursor.hear('報告します', 'self', 3500, 1000)
  expect(cursor.line).toBe(1)
})

const longReading = Array.from({ length: 160 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join('')
it.each([145, 160, 400])('§107 follows a single exact %i-character final and the next sentence', (length) => {
  const phrase = Array.from({ length }, (_, i) => String.fromCodePoint(0x4e00 + i)).join('')
  const next = '続いて質問にお答えします'
  const cursor = new ReadingPosition(indexScript([phrase, next, '最後'].join('\n')))
  cursor.hear(phrase, 'self', 1)
  expect(cursor.line).toBe(cursor.script.rows.length - 2)
  cursor.hear(next, 'self', 2)
  expect(cursor.line).toBe(cursor.script.rows.length - 1)
})
it('§107 holds on repeated long readings unless explicitly aligned', () => {
  const cursor = new ReadingPosition(indexScript([longReading, longReading, '最後'].join('\n')))
  cursor.hear(longReading, 'unknown', 1)
  expect(cursor.line).toBe(0)
  const second = cursor.script.starts.indexOf(160)
  cursor.select(second)
  cursor.hear(longReading, 'unknown', 2)
  expect(cursor.line).toBe(cursor.script.rows.length - 1)
})
it('§107 does not jump to distant long readings or commit an unrelated final by its prefix', () => {
  const cursor = new ReadingPosition(indexScript(['前'.repeat(97), longReading, '最後'].join('\n')))
  cursor.hear(longReading, 'self', 1)
  expect(cursor.line).toBe(0)
  const aside = new ReadingPosition(indexScript([longReading, '最後'].join('\n')))
  aside.hear(longReading + '外'.repeat(80), 'self', 1)
  expect(aside.line).toBe(0)
})

it.each([
  ['مرحبا', 'mrHba'],
  ['שלום', 'shlvm'],
  ['नमस्ते', 'nmste'],
  ['বাংলা', 'baaNlaa'],
  ['اردو', 'ardw'],
  ['สวัสดี', 'swasdii'],
])('§109 displays %s locally while following the original', (word, display) => {
  const phrase = word.repeat(12)
  const s = indexScript(phrase + '\n日本語')
  expect(s.rows.join('')).toBe(display.repeat(12) + '日本語')
  expect(s.text).toBe(phrase.normalize('NFKC') + '日本語')
  expect(s.rows.every((r) => fits('▶ ' + r, 568))).toBe(true)
  const cursor = new ReadingPosition(s)
  cursor.hear(phrase, 'self', 1)
  expect(cursor.line).toBe(s.rows.length - 1)
})
it('§109 checks expanded script links and keys', () => {
  const settings = parseSettings('')
  settings.search.tavily.apiKey = 'sample-shlvm'
  expect(unsafeTranscript('sample-שלום', settings)).toBe(true)
  expect(() => indexScript('example.שלום/docs')).toThrow()
  expect(sanitizeGlyphs('日本語 שלום ⚠')).toBe('日本語 shlvm ?')
})
it('§109 aligns each hard break to the letter it intersects', () => {
  const script = indexScript('ש'.repeat(200))
  let count = 0
  for (const [i, row] of script.rows.entries()) {
    expect(script.starts[i]).toBe(Math.floor(count / 2))
    count += row.length
  }
  expect(count).toBe(400)
})
