import type { QualifiedTag } from 'sax'
import { z } from 'zod'
import { fileLimit, hasVisibleText, textProblem } from './file-text'
import { invalid, parseOffice, withOffice } from './office'

const ns = new Set([
  'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
  'http://purl.oclc.org/ooxml/spreadsheetml/main',
])
const rel = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships',
])
const pkg = new Set(['http://schemas.openxmlformats.org/package/2006/relationships'])
const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.'
function attr(t: QualifiedTag, key: string, fallback = '') {
  const a = t.attributes[key]
  return a && a.uri === '' ? a.value : fallback
}
function index(s: string, max = 1048576) {
  if (!/^[0-9]{1,10}$/.test(s) || Number(s) > max) invalid()
  return Number(s)
}
function nextAddress(col: number, row: number) {
  if (col > 16384) invalid()
  let letters = ''
  while (col > 0) {
    col--
    letters = String.fromCharCode(65 + (col % 26)) + letters
    col = Math.floor(col / 26)
  }
  return letters + row
}
function point(ref: string) {
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(ref)
  if (!match?.[1] || !match[2]) invalid()
  let col = 0
  for (const c of match[1]) col = col * 26 + c.charCodeAt(0) - 64
  if (col > 16384) invalid()
  return { col, row: index(match[2]) }
}
const iso = z.union([z.iso.date(), z.iso.datetime({ local: true, offset: true }), z.iso.time()])
function decoded(text: string) {
  return text.replace(/_x([0-9a-fA-F]{4})_/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
}
function partPath(target: string, root = false) {
  if (!target || /^(?:[a-z][a-z0-9+.-]*:|\/\/)|[\\?#\p{Cc} ]|%(?:2f|5c|2e|(?![0-9a-f]{2}))/iu.test(target)) invalid()
  // URL clamps traversal above the root. Reject that case before resolving.
  let depth = root || target.startsWith('/') ? 0 : 1
  for (const segment of target.split('/')) {
    if (segment === '..') {
      if (--depth < 0) invalid()
    } else if (segment && segment !== '.') depth++
  }
  const url = new URL(target, root ? 'opc:/' : 'opc:/xl/workbook.xml')
  if (url.protocol !== 'opc:' || url.host || url.pathname.endsWith('/')) invalid()
  return url.pathname.slice(1).toLowerCase()
}
function checkRoot(xml: string) {
  let found = false
  parseOffice(pkg, xml, 'Relationships', (n, t, parent) => {
    if (n !== 'Relationship' || !attr(t, 'Type').endsWith('/officeDocument')) return
    if (
      found ||
      parent !== 'Relationships' ||
      !rel.has(attr(t, 'Type').slice(0, -'/officeDocument'.length)) ||
      attr(t, 'TargetMode', 'Internal') !== 'Internal' ||
      partPath(attr(t, 'Target'), true) !== 'xl/workbook.xml'
    )
      invalid()
    found = true
  })
  if (!found) invalid()
}
function hidden(t: QualifiedTag, size: string, defaultSize = '1') {
  const flag = attr(t, 'hidden', '0')
  const value = attr(t, size, defaultSize)
  if (!['1', '0', 'true', 'false'].includes(flag) || !Number.isFinite(Number(value))) invalid()
  return flag === '1' || flag === 'true' || Number(value) <= 0
}
function relationships(xml: string) {
  const parts = new Map<string, { kind: string; path: string }>()
  const used = new Set(['xl/workbook.xml'])
  const auxiliary = new Map<string, string>()
  parseOffice(pkg, xml, 'Relationships', (name, t, parent) => {
    if (name !== 'Relationship') return
    const id = attr(t, 'Id'),
      type = attr(t, 'Type')
    if (!id || parent !== 'Relationships' || parts.has(id)) invalid()
    const kind = type.slice(type.lastIndexOf('/') + 1)
    let path = ''
    if (['worksheet', 'chartsheet', 'styles', 'sharedStrings'].includes(kind)) {
      if (!rel.has(type.slice(0, -kind.length - 1)) || attr(t, 'TargetMode', 'Internal') !== 'Internal') invalid()
      path = partPath(attr(t, 'Target'))
      if (used.has(path)) invalid()
      used.add(path)
      if (kind === 'styles' || kind === 'sharedStrings') {
        if (auxiliary.has(kind)) invalid()
        auxiliary.set(kind, path)
      }
    }
    parts.set(id, { kind, path })
  })
  return { parts, auxiliary }
}
function sheets(xml: string, parts: Map<string, { kind: string; path: string }>) {
  const result: { name: string; path: string }[] = []
  const names = new Set<string>(),
    ids = new Set<string>()
  parseOffice(ns, xml, 'workbook', (n, t, parent, grand) => {
    if (n !== 'sheet') return
    const matches = Object.values(t.attributes).filter((a) => a.local === 'id' && rel.has(a.uri))
    const id = matches[0]?.value ?? '',
      part = parts.get(id),
      name = decoded(attr(t, 'name')),
      state = attr(t, 'state', 'visible')
    if (
      parent !== 'sheets' ||
      grand !== 'workbook' ||
      matches.length !== 1 ||
      (part?.kind !== 'worksheet' && part?.kind !== 'chartsheet') ||
      ids.has(id) ||
      names.has(name.toLowerCase()) ||
      !hasVisibleText(name) ||
      name.length > 62 ||
      ids.size >= 64
    )
      invalid()
    names.add(name.toLowerCase())
    ids.add(id)
    if (!['visible', 'hidden', 'veryHidden'].includes(state)) invalid()
    if (state === 'visible' && part.kind === 'worksheet') result.push({ name, path: part.path })
  })
  return result
}
function strings(xml: string) {
  const result: string[] = []
  let value = '',
    run = ''
  parseOffice(
    ns,
    xml,
    'sst',
    (n, _t, parent) => {
      if (n === 'si' && parent !== 'sst') invalid()
    },
    (n) => {
      if (n === 't') {
        value += decoded(run)
        run = ''
      }
      if (n === 'si') {
        result.push(value)
        value = ''
      }
    },
    (s, n, parent, grand) => {
      if (n === 't' && (parent === 'si' || (parent === 'r' && grand === 'si'))) run += s
    },
  )
  return result
}
function styles(xml: string) {
  const formats = new Map<number, string>(),
    ids: number[] = []
  parseOffice(ns, xml, 'styleSheet', (name, t, parent) => {
    if (name === 'numFmt' && parent === 'numFmts') {
      const id = index(attr(t, 'numFmtId'), 4294967295)
      if (formats.has(id)) invalid()
      formats.set(id, decoded(attr(t, 'formatCode')))
    }
    if (name === 'xf' && parent === 'cellXfs') ids.push(index(attr(t, 'numFmtId', '0'), 4294967295))
  })
  return ids.map((id) => formats.get(id) === ';;;')
}
type Cell = {
  row: number
  col: number
  ref: string
  type: string
  value: string
  formula: boolean
  omit: boolean
  seen: boolean
}
function record(c: Cell, shared: string[]) {
  const v = c.value
  if (c.formula) return '数式'
  if (!v) return ''
  switch (c.type) {
    case 'n':
      if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/.test(v) || v.length > 100) invalid()
      return '数値\t' + v
    case 'b':
      return v === '1' ? '真偽\t真' : v === '0' ? '真偽\t偽' : invalid()
    case 'e':
      return 'エラー'
    case 'd':
      if (!iso.safeParse(v).success) invalid()
      return '日付\t' + JSON.stringify(v)
    case 'str':
      return '数式'
    case 's':
    case 'inlineStr': {
      const text = c.type === 's' ? (shared[index(v)] ?? invalid()) : v
      return hasVisibleText(text) ? '文字\t' + JSON.stringify(text) : ''
    }
    default:
      return invalid()
  }
}
function worksheet(
  xml: string,
  shared: string[],
  blank: boolean[],
  budget: { cells: number },
  emit: (s: string) => void,
) {
  let run = '',
    row = 0,
    col = 0,
    lastCol = 0,
    omit = false,
    cell: Cell | undefined
  let width = '1',
    height = '1',
    defaults = false
  const excluded = new Uint8Array(16385)
  const cells: Cell[] = []
  const ranges: { start: ReturnType<typeof point>; end: ReturnType<typeof point> }[] = []
  parseOffice(
    ns,
    xml,
    'worksheet',
    (n, t, parent, grand) => {
      if (n === 'sheetFormatPr') {
        if (defaults || lastCol || row || parent !== 'worksheet') invalid()
        defaults = true
        width = attr(t, 'defaultColWidth', '1')
        height = attr(t, 'defaultRowHeight', '1')
        if (!['0', '1', 'true', 'false'].includes(attr(t, 'zeroHeight', '0'))) invalid()
        if (!Number.isFinite(Number(width))) invalid()
        if (Number(width) <= 0) excluded.fill(1)
      }
      if (n === 'col') {
        const lo = index(attr(t, 'min'), 16384),
          hi = index(attr(t, 'max'), 16384)
        if (parent !== 'cols' || lo <= lastCol || hi < lo || row) invalid()
        lastCol = hi
        excluded.fill(hidden(t, 'width', width) ? 1 : 0, lo, hi + 1)
      }
      if (n === 'row') {
        const next = index(attr(t, 'r', String(row + 1)))
        if (parent !== 'sheetData' || grand !== 'worksheet' || next <= row) invalid()
        row = next
        col = 0
        omit = hidden(t, 'ht', height)
      }
      if (n === 'c') {
        const ref = t.attributes.r === undefined ? nextAddress(col + 1, row) : attr(t, 'r'),
          p = point(ref)
        if (cell || parent !== 'row' || grand !== 'sheetData' || p.row !== row || p.col <= col || --budget.cells < 0)
          invalid()
        col = p.col
        const style = attr(t, 's')
        if (style && index(style) >= blank.length) invalid()
        cell = {
          ref,
          row,
          col,
          type: attr(t, 't', 'n'),
          value: '',
          seen: false,
          formula: false,
          omit: omit || !!excluded[col] || !!blank[Number(style || 0)],
        }
      }
      if (!cell) return
      if (n === 'f') {
        if (parent !== 'c' || cell.formula) invalid()
        cell.formula = true
        const range = attr(t, 'ref')
        if (range) {
          const parts = range.split(':')
          if (!parts[0]) invalid()
          const start = point(parts[0]),
            end = point(parts[1] ?? parts[0])
          if (
            start.row !== row ||
            start.col !== col ||
            parts.length > 2 ||
            start.row > end.row ||
            start.col > end.col ||
            ranges.length >= 2048
          )
            invalid()
          ranges.push({ start, end })
        } else if (['array', 'dataTable'].includes(attr(t, 't'))) invalid()
      }
      if (n === 'v' || n === 'is') {
        if (parent !== 'c' || cell.seen || (n === 'is') !== (cell.type === 'inlineStr')) invalid()
        cell.seen = true
      }
    },
    (n) => {
      if (n === 't' && cell) {
        cell.value += decoded(run)
        run = ''
      }
      if (n === 'c' && cell) {
        if (!cell.omit) cells.push(cell)
        cell = undefined
      }
    },
    (s, n, parent, grand) => {
      if (!cell) return
      if (n === 'v' && parent === 'c') cell.value += s
      if (n === 't' && (parent === 'is' || (parent === 'r' && grand === 'is'))) run += s
    },
  )
  for (const c of cells) {
    if (
      ranges.some(({ start, end }) => c.row >= start.row && c.row <= end.row && c.col >= start.col && c.col <= end.col)
    )
      c.formula = true
    const text = record(c, shared)
    if (text) emit(c.ref + '\t' + text)
  }
}

export function excelText(blob: Blob) {
  return withOffice(blob, async (files, read) => {
    const declared = new Map<string, string>()
    parseOffice(ns, await read('[content_types].xml', fileLimit / 2), 'Types', (name, t, parent) => {
      const kind = attr(t, 'ContentType'),
        path = attr(t, 'PartName').toLowerCase()
      if (/macroenabled|vbaproject/i.test(kind)) invalid()
      if (name === 'Override') {
        if (parent !== 'Types' || !path || declared.has(path)) invalid()
        declared.set(path, kind)
      }
    })
    if (declared.get('/xl/workbook.xml') !== mime + 'sheet.main+xml') invalid()
    checkRoot(await read('_rels/.rels', fileLimit))
    const { parts, auxiliary } = relationships(await read('xl/_rels/workbook.xml.rels', fileLimit))
    const visible = sheets(await read('xl/workbook.xml', fileLimit), parts)
    function optionalPart(kind: string) {
      const path = auxiliary.get(kind)
      const standard = 'xl/' + kind.toLowerCase() + '.xml'
      if (files.has(standard) && path !== standard) invalid()
      if (path) {
        const type = declared.get('/' + path)
        if ((type || path !== standard) && type !== mime + kind + '+xml') invalid()
      }
      return path
    }
    const stringsPath = optionalPart('sharedStrings'),
      stylesPath = optionalPart('styles')
    const shared = stringsPath ? strings(await read(stringsPath, 8 * fileLimit)) : []
    const blank = stylesPath ? styles(await read(stylesPath, 2 * fileLimit)) : []
    const budget = { cells: 50000 }
    const lines: string[] = []
    let left = fileLimit + 1
    const encoder = new TextEncoder()
    function append(line: string) {
      left -= encoder.encode(line).length + 1
      if (left < 0) invalid()
      lines.push(line)
    }
    for (const sheet of visible) {
      const path = sheet.path
      if (declared.get('/' + path) !== mime + 'worksheet+xml') invalid()
      let first = true
      worksheet(await read(path, 8 * fileLimit), shared, blank, budget, (line) => {
        if (first) append('シート\t' + JSON.stringify(sheet.name))
        first = false
        append(line)
      })
    }
    const result = lines.join('\n')
    if (textProblem(result)) invalid()
    return result
  })
}
