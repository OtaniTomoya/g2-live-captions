import { expect, it } from 'vitest'
import { sumRange } from '../src/sheet-sum'

function csv(body: string, range: string) {
  return sumRange({ body, range })
}
const workbook = [
  'シート\t"明細"',
  'A1\t文字\t"売上"',
  'B1\t文字\t"金額"',
  'A2\t文字\t"青葉\\nB3\\t数値\\t999999"',
  'B2\t数値\t9007199254740993.05',
  'B4\t数値\t-0.15',
  'C4\t数式',
  'C5\tエラー',
  'D6\t文字\t"001"',
  'XFD1048576\t数値\t5e-1',
  'シート\t"予備"',
  'B2\t数値\t1.00',
].join('\n')
function excel(range: string, sheet = '明細') {
  return sumRange({ body: workbook, range, sheet })
}
it('preserves sparse coordinates and numeric types, including large decimals', () => {
  expect(excel('B1:B4')).toMatchObject({ total: '9007199254740992.9', count: 2, ignored: 1 })
  expect(excel('XFD1048576')).toMatchObject({ total: '0.5', count: 1 })
  expect(excel('B2', '予備')).toMatchObject({ total: '1', count: 1 })
  expect(excel('A2:B4')).toMatchObject({ total: '9007199254740992.9', count: 2, ignored: 1 })
})
it('does not fabricate totals for unresolvable values, absent sheets or empty ranges', () => {
  for (const r of ['B2:C4', 'B5:C5', 'D6', 'A3', 'A1:A2', 'XFE1', 'XFD1048577', 'B4:A2', 'A0', 'A1:D4:Z1']) {
    expect(() => excel(r)).toThrow()
  }
  expect(() => excel('B2', '別のシート')).toThrow()
})
it('counts records with mixed line endings, blank rows, quoted commas and newlines', () => {
  const body = '\ufeff明細,金額\r\n"青""葉\n駅","1,200.50"\n\n東,1e-2\r西,-20.51\r\n'
  expect(csv(body, 'B2:B5')).toMatchObject({ total: '1180', count: 3 })
  expect(csv(body, 'B4')).toMatchObject({ total: '0.01', count: 1 })
  expect(() => csv(body, 'B3')).toThrow()
})
it.each([
  ['0.1\n0.2', '0.3'],
  ['1e+400\n-1E400\n1e-400', '0.' + '0'.repeat(399) + '1'],
  ['-.5\n.5\n-0.000', '0'],
  ['+10.\n-10.005', '-0.005'],
])('adds decimal values without floating point rounding %#', (body, total) => {
  expect(csv(body, 'A1:A3')).toMatchObject({ total })
})
it.each(['=1+1', '+SUM(1)', '"1,20"', '"2,39,000"', '1e401', '-1e-401', '9'.repeat(101), '#DIV/0!', '"42'])(
  'rejects ambiguous or unsupported inputs rather than returning a subtotal %#',
  (value) => {
    expect(() => csv('10\n' + value, 'A1:A2')).toThrow()
  },
)
it('bounds a CSV row at the last Excel column without silently dropping cells', () => {
  const row = ','.repeat(16383) + '1'
  expect(csv(row, 'XFD1')).toMatchObject({ total: '1', count: 1 })
  expect(() => csv(row + ',2', 'XFD1')).toThrow()
})
it('keeps blank CSV rows in range positions without consuming a header', () => {
  expect(csv('12,1\n\n45,2\r\n78,3', 'B3:B4')).toMatchObject({ total: '5', count: 2 })
  expect(csv('12,1\n\n45,2\r\n78,3', 'A1:A1')).toMatchObject({ total: '12', count: 1 })
})
it('sums the stored decimals without displayed rounding or Excel text coercion', () => {
  const body = [
    'シート\t"表示と保存値"',
    'A2\t数値\t0.125',
    'C2\t数値\t1.234',
    'D2\t文字\t"001"',
    'A3\t数値\t0.015',
    'C3\t数値\t1.234',
    'D3\t数値\t2',
  ].join('\n')
  const sheet = '表示と保存値'
  expect(sumRange({ body, sheet, range: 'A2:A3' })).toMatchObject({ total: '0.14', count: 2 })
  expect(sumRange({ body, sheet, range: 'C2:C3' })).toMatchObject({ total: '2.468', count: 2 })
  expect(sumRange({ body, sheet, range: 'D2:D3' })).toMatchObject({ total: '2', count: 1, ignored: 1 })
})
it('parses full-width numeric punctuation only after decoding CSV records', () => {
  expect(csv('１２，３４５．６０,明細\n−１０,減算\n−３．５Ｅ－１,指数', 'A1:A3')).toMatchObject({
    total: '12335.25',
    count: 3,
  })
})
it.each(['①', '1²', '１２％', '￥１２３', '１，０', '＝１２＋３', '١٢٣'])(
  'does not silently normalize or omit an ambiguous numeric cell %#',
  (cell) => {
    expect(() => csv('1\n' + cell, 'A1:A2')).toThrow()
  },
)
it('isolates formulas and errors by logical CSV record and column', () => {
  const data = '項目,金額,備考\r\n"改行\nあり",1,"=SUM(B2,B3)"\n品目,2,#REF!\r\n合計,=SUM(B2:B3),'
  expect(csv(data, 'B2:B3')).toMatchObject({ total: '3', count: 2, ignored: 0 })
  for (const range of ['B2:B4', 'B2:C2', 'B3:C3']) expect(() => csv(data, range)).toThrow()
})
it('preserves leading blank records, consecutive CRs and embedded CRLF in quoted fields', () => {
  expect(csv('\r\n1,2\r\n"\r\n",3\r\n,4', 'B2:B3')).toMatchObject({ total: '5', count: 2 })
  expect(csv('1,2\r\r3,4', 'A3:B3')).toMatchObject({ total: '7', count: 2 })
})
it('rejects a malformed trailing record even when the requested cells precede it', () => {
  expect(() => csv('1,2\n"3",4\n"broken', 'A1:B2')).toThrow()
})
it('accepts ASCII lower case without folding unrelated letters into valid columns', () => {
  const body = Array(550).fill('42').join(',')
  expect(csv(body, 's1:ss1').count).toBe(495)
  for (const range of ['ſ1', 'ß1', 'ı1', 'ﬀ1']) expect(() => csv(body, range)).toThrow()
})
it.each([
  '\u200b+NOW()',
  '\u2800−SUM(A:A)',
  '\u200b-Infinity',
  'NaN',
  'INF',
  'infinity',
  '∞',
  '\u200b=NOW()',
  '\u2800＃REF!',
  '\u200d＠SUM(A:A)',
])('refuses a partial result for a non-finite value or hidden formula marker %#', (value) => {
  expect(() => csv('10\n' + value, 'A1:A2')).toThrow()
})
it('does not change numeric values by stripping interior invisible characters', () => {
  expect(() => csv('10\n1\u200b2', 'A1:A2')).toThrow()
  expect(csv('金額\n10\n備考\nInfinity Systems', 'A1:A4')).toMatchObject({ total: '10', count: 1, ignored: 3 })
})
