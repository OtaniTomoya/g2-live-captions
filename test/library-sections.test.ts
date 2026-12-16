import { expect, it } from 'vitest'
import { cite, sections } from '../src/library-sections'

it('retains context when the quote occurs in the original and a correction', () => {
  const text = '📄 旧版\n納期は木曜日。\n訂正\n納期は木曜日。ではなく金曜日。'
  const input = { position: 361, text }
  expect(cite(input, '納期は木曜日。')).toEqual({ start: 361, end: 360 + Array.from(text).length, repeated: true })
  const { start, end } = cite(input, '金曜日。')
  expect(
    Array.from(text)
      .slice(start - 361, end - 360)
      .join(''),
  ).toBe('金曜日。')
})
it('detects overlapping matches', () => {
  expect(cite({ position: 7, text: 'あああ' }, 'ああ')).toEqual({ start: 7, end: 9, repeated: true })
})
it.each(['\ud83d', '\udcc4', '\udcc4紙', '偽', '\n'])('rejects invalid or missing matches %#', (quote) => {
  expect(() => cite({ position: 1, text: '📄紙\n' }, quote)).toThrow()
})
it('round trips exact code point positions for a mixture of scripts and line breaks', () => {
  const body = 'あ𠮷\r\n🎤\t𠮷野家\n📄資料\t東京\r\n東京\t資料か\u3099'
  const chars = Array.from(body)
  for (let i = 0; i < chars.length; i++) {
    const text = chars.slice(i).join('')
    for (let j = i; j < chars.length; j++) {
      const quote = chars.slice(j, j + 3).join('')
      if (!quote.trim()) continue
      const { start, end, repeated } = cite({ position: i + 1, text }, quote)
      expect(chars.slice(start - 1, end).join('')).toBe(repeated ? text : quote)
    }
  }
})
it('never joins unmatched surrogates across the quote and excerpt boundary', () => {
  expect(() => cite({ position: 1, text: '\udcc4📄' }, '\ud83d')).toThrow()
})

const section = (body: string, excel: boolean, excerpt: { position: number; text: string }, quote: string) =>
  sections(body, excel, [{ ...excerpt, quote }])[0]!
it('cites only the matching cell even for duplicate labels with emoji', () => {
  const body = 'シート\t"📄"\nA1\t数値\t44\nシート\t"📄 "\nB12\t数値\t44'
  const text = '12\t数値\t44'
  expect(section(body, true, { position: Array.from(body).length - text.length + 1, text }, '44')).toMatchObject({
    first: '4行目　2　📄 　B12',
    last: '4行目　2　📄 　B12',
  })
  expect(section(body, true, { position: 1, text: body }, '44')).toMatchObject({
    first: '1行目　1　📄　見出し',
    last: '4行目　2　📄 　B12',
    repeated: true,
  })
})
it('resolves CRLF, empty lines and mid-line quotes across pages', () => {
  const body = '1ページ\r\n例\r\n\r\n2ページ\n𠮷野\n東京\r大阪'
  const text = '野\n東京\r大阪'
  expect(section(body, false, { position: Array.from(body).length - text.length + 1, text }, '野\n東京')).toMatchObject(
    { first: '5行目', last: '6行目' },
  )
  expect(() => section(body, false, { position: 1, text }, '東京')).toThrow()
})
