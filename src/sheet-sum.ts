import { parse } from 'csv-parse/browser/esm/sync'
import { point } from './sheet-range'

type Problem = 'range' | 'number' | 'formula' | 'empty' | 'format'
function fail(problem: Problem): never {
  throw new Error(problem)
}
// A 100-character literal shifted down by at most 400 decimal places fits exactly.
const scale = 500
function decimal(value: string) {
  if (value.length > 100) fail('number')
  const m = /^([+-]?)((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d*)?|\.\d+)(?:[Ee]([+-]?\d+))?$/.exec(value)
  if (!m?.[2]) fail('number')
  const exponent = Number(m[3] ?? 0)
  if (Math.abs(exponent) > 400) fail('number')
  const [integer = '', fraction = ''] = m[2].replaceAll(',', '').split('.')
  return BigInt(m[1] + integer + fraction) * 10n ** BigInt(scale + exponent - fraction.length)
}
function format(n: bigint) {
  const digits = (n < 0n ? -n : n).toString().padStart(scale + 1, '0')
  const fraction = digits.slice(-scale).replace(/0+$/, '')
  return (n < 0n ? '-' : '') + digits.slice(0, -scale) + (fraction ? '.' + fraction : '')
}
export type SumInput = { body: string; range: string; sheet?: string }
export function sumRange({ body, range, sheet }: SumInput) {
  if (!/^[a-zA-Z0-9:]+$/.test(range.trim())) fail('range')
  const [a = '', b = a, ...rest] = range.trim().toUpperCase().split(':')
  const start = point(a),
    end = point(b)
  if (rest.length || end.row < start.row || end.col < start.col) fail('range')
  let n = 0n,
    count = 0,
    ignored = 0
  function add(text: string) {
    n += decimal(text)
    count++
  }
  if (sheet !== undefined) {
    let selected = false,
      seen = false
    for (const line of body.split('\n')) {
      if (line.startsWith('シート\t')) {
        selected = JSON.parse(line.slice(4)) === sheet
        if (selected && seen) fail('format')
        if (selected) seen = true
        continue
      }
      if (!selected) continue
      const [address = '', type, value] = line.split('\t')
      const { row, col } = point(address)
      if (row < start.row || row > end.row || col < start.col || col > end.col) continue
      if (type === '数値' && value) add(value)
      else if (type === '文字' || type === '真偽' || type === '日付') ignored++
      else fail('formula')
    }
    if (!seen) fail('format')
  } else {
    let row = 0
    parse(body, {
      bom: true,
      record_delimiter: ['\r\n', '\n', '\r'],
      relax_column_count: true,
      cast: (value, ctx) => {
        if (ctx.index >= 16384) fail('format')
        return value
      },
      on_record: (cells: string[]) => {
        row++
        if (row > 1048576) fail('format')
        if (row >= start.row && row <= end.row) {
          for (let i = start.col - 1; i < Math.min(end.col, cells.length); i++) {
            const text = (cells[i] ?? '')
              .trim()
              .replace(/[０-９．，＋－Ｅｅ]/g, (c) => c.normalize('NFKC'))
              .replaceAll('−', '-')
            if (!text) continue
            const visible = text.replace(/[\p{Default_Ignorable_Code_Point}\u2800]/gu, '').trim()
            if (/^[=＝@＠#＃]/.test(visible)) fail('formula')
            if (/^(?:NaN|Inf(?:inity)?|∞)$/i.test(visible)) fail('number')
            if (/[\p{N}\p{Sc}%％]/u.test(text) || /^[+.-]/.test(visible)) add(text)
            else ignored++
          }
        }
        return null
      },
    })
  }
  if (!count) fail('empty')
  return { total: format(n), count, ignored }
}
