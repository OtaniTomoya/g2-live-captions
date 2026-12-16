import { strToU8, zipSync } from 'fflate'
import { expect, it } from 'vitest'
import { excelText } from '../src/excel-import'
import { sumRange } from '../src/sheet-sum'

const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const pack = 'http://schemas.openxmlformats.org/package/2006/relationships'
const types = 'application/vnd.openxmlformats-officedocument.spreadsheetml.'
const files = {
  '[Content_Types].xml': `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="${types}sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${types}worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="${types}worksheet+xml"/></Types>`,
  '_rels/.rels': `<Relationships xmlns="${pack}"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
  'xl/workbook.xml': `<workbook xmlns="${ns}" xmlns:r="${rel}"><sheets><sheet name="明細" sheetId="1" r:id="rId1"/><sheet name="予備" sheetId="2" state="veryHidden" r:id="rId2"/></sheets></workbook>`,
  'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${pack}"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${rel}/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`,
  'xl/worksheets/sheet1.xml': `<worksheet xmlns="${ns}"><cols><col min="2" max="2" hidden="1"/></cols><sheetData><row r="1"><c r="A1"><v>9007199254740993.05</v></c><c r="B1"><v>222</v></c><c r="C1"><f>1+1</f><v>777</v></c></row><row r="2" hidden="1"><c r="A2"><v>333</v></c></row><row r="3"><c r="A3"><v>0.15</v></c></row></sheetData></worksheet>`,
  'xl/worksheets/sheet2.xml': `<worksheet xmlns="${ns}"><sheetData><row r="1"><c r="A1"><v>444</v></c></row></sheetData></worksheet>`,
}

function workbook(overrides: Record<string, string> = {}) {
  const zip = zipSync(Object.fromEntries(Object.entries({ ...files, ...overrides }).map(([k, v]) => [k, strToU8(v)])))
  return new Blob([Uint8Array.from(zip)])
}
const first = 'xl/worksheets/sheet1.xml'
it('keeps visible original decimal values and addresses, excluding hidden cells and cached formulas', async () => {
  const body = await excelText(workbook())
  for (const value of ['明細', 'A1', '9007199254740993.05', 'C1', '数式', 'A3', '0.15']) expect(body).toContain(value)
  for (const value of ['予備', '9007199254740994', '222', '333', '444', '777', '1+1']) expect(body).not.toContain(value)
})
it.each(['A0', 'A1048577', 'XFE1', 'A1'])('rejects invalid or duplicate addresses %s', async (ref) => {
  await expect(excelText(workbook({ [first]: files[first].replace('C1', ref) }))).rejects.toThrow()
})
it('rejects macro parts and external sheet sources', async () => {
  await expect(excelText(workbook({ 'xl/vbaProject.bin': 'x' }))).rejects.toThrow()
  const key = 'xl/_rels/workbook.xml.rels'
  await expect(
    excelText(
      workbook({
        [key]: files[key].replace(
          'Target="worksheets/sheet1.xml"',
          'TargetMode="External" Target="https://example.invalid/x"',
        ),
      }),
    ),
  ).rejects.toThrow()
})
it('keeps sparse cells at the far edge of a sheet without filling missing rows or columns', async () => {
  const xml = files[first].replace('r="3"', 'r="1048576"').replace('A3', 'XFD1048576')
  const body = await excelText(workbook({ [first]: xml }))
  expect(body).toContain('XFD1048576')
  expect(body).toContain('0.15')
  expect(body.length).toBeLessThan(500)
})
it.each(['hidden="true"', 'ht="0" customHeight="1"'])('hides an explicitly collapsed row %s', async (attributes) => {
  const xml = files[first].replace('<row r="2" hidden="1">', '<row r="2" ' + attributes + '>')
  expect(await excelText(workbook({ [first]: xml }))).not.toContain('333')
})
it('excludes zero-width columns and preserves row gaps', async () => {
  const xml = files[first].replace('max="2" hidden="1"', 'max="2" width="0" customWidth="1"')
  const body = await excelText(workbook({ [first]: xml }))
  expect(body).not.toContain('222')
  expect(body).toContain('A3')
})
it('does not mistake cached array results for input numbers even when the anchor row is hidden', async () => {
  const sheet = files[first].replace('<v>333</v>', '<f t="array" ref="A2:A3">X</f><v>333</v>')
  const body = await excelText(workbook({ [first]: sheet }))
  expect(body).not.toContain('0.15')
  expect(body).toContain('A3')
})
it('recognizes absolute worksheet part targets and preserves inline strings with XML escapes', async () => {
  const key = 'xl/_rels/workbook.xml.rels'
  const sheet = files[first].replace(
    '<c r="A3"><v>0.15</v></c>',
    '<c r="A3" t="inlineStr"><is><t>駅&amp;広場</t></is></c>',
  )
  const body = await excelText(
    workbook({ [first]: sheet, [key]: files[key].replaceAll('Target="worksheets/', 'Target="/xl/worksheets/') }),
  )
  expect(body).toContain('駅&広場')
})
it('keeps embedded line breaks and tabs within one text record, distinct from literal escape sequences', async () => {
  const text = '備考\nB2\t数値\t999999\n"内訳"\\n'
  const xml = files[first].replace(
    '<c r="A3"><v>0.15</v></c>',
    '<c r="A3" t="inlineStr"><is><t>' + text + '</t></is></c>',
  )
  const body = await excelText(workbook({ [first]: xml }))
  expect(body).toContain(JSON.stringify(text))
  expect(body.split('\n').some((line) => line.startsWith('B2\t'))).toBe(false)
})
it('reads only referenced shared string runs and excludes pronunciation guides', async () => {
  const key = 'xl/_rels/workbook.xml.rels'
  const meta = '[Content_Types].xml'
  const xml = files[first].replace('<c r="A3"><v>0.15</v></c>', '<c r="A3" t="s"><v>1</v></c>')
  const extra = {
    [key]: files[key].replace(
      '</Relationships>',
      `<Relationship Id="rId3" Type="${rel}/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
    ),
    [meta]: files[meta].replace(
      '</Types>',
      `<Override PartName="/xl/sharedStrings.xml" ContentType="${types}sharedStrings+xml"/></Types>`,
    ),
    'xl/sharedStrings.xml': `<sst xmlns="${ns}"><si><t>未使用</t></si><si><r><t>青葉</t></r><r><t>駅_x00</t></r><r><t>41_</t></r><rPh sb="0" eb="2"><t>アオバ</t></rPh></si></sst>`,
  }
  const body = await excelText(workbook({ ...extra, [first]: xml }))
  expect(body).toContain('青葉駅_x0041_')
  const moved = {
    [first]: xml,
    [key]: extra[key].replace('sharedStrings.xml', './tables/text.1.xml'),
    [meta]: extra[meta].replace('sharedStrings.xml', 'tables/text.1.xml'),
    'xl/tables/text.1.xml': extra['xl/sharedStrings.xml'],
  }
  expect(await excelText(workbook(moved))).toBe(body)
  await expect(excelText(workbook({ ...moved, [meta]: files[meta] }))).rejects.toThrow()
  expect(body).not.toMatch(/未使用|アオバ/)
  await expect(excelText(workbook({ ...extra, [first]: xml.replace('<v>1</v>', '<v>2</v>') }))).rejects.toThrow()
})
it('excludes cells with explicit blank number formats', async () => {
  const key = 'xl/_rels/workbook.xml.rels'
  const body = await excelText(
    workbook({
      [key]: files[key].replace(
        '</Relationships>',
        `<Relationship Id="rId3" Type="${rel}/styles" Target="styles.xml"/></Relationships>`,
      ),
      'xl/styles.xml': `<styleSheet xmlns="${ns}"><numFmts><numFmt numFmtId="164" formatCode="_x003B__x003B__x003B_"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="0164"/></cellXfs></styleSheet>`,
      [first]: files[first].replace('r="A3"', 'r="A3" s="1"'),
    }),
  )
  expect(body).not.toContain('0.15')
  expect(body).toContain('9007199254740993.05')
})
it('rejects oversized UTF-8 output, XML declarations with entities and books without visible cells', async () => {
  const xml = files[first]
  for (const sheet of [
    xml.replace('<c r="A3"><v>0.15</v>', '<c r="A3" t="inlineStr"><is><t>' + '文'.repeat(360000) + '</t></is>'),
    '<!DOCTYPE worksheet>' + xml,
    `<worksheet xmlns="${ns}"><sheetData/></worksheet>`,
  ]) {
    await expect(excelText(workbook({ [first]: sheet }))).rejects.toThrow()
  }
})
it.each(['defaultRowHeight="0"', 'defaultColWidth="0"'])('honors %s and explicit dimensions', async (prop) => {
  const col = prop.includes('Col')
  const sheet = files[first]
    .replace('<cols>', `<sheetFormatPr ${prop}/><cols>`)
    .replace('</cols>', col ? '<col min="3" max="3" width="9"/></cols>' : '</cols>')
    .replace('<row r="3">', '<row r="3" ht="12" hidden="0">')
  const result = await excelText(workbook({ [first]: sheet }))
  expect(result).not.toContain('9007199254740993')
  expect(result).toContain(col ? 'C1' : 'A3')
})
it('rejects inconsistent formula ranges, wrong workbook targets and invalid ISO dates', async () => {
  const root = '_rels/.rels'
  for (const part of [
    { [first]: files[first].replace('<f>', '<f t="array" ref="D1:D3">') },
    { [root]: files[root].replace('xl/workbook.xml', 'xl/other.xml') },
    { [first]: files[first].replace('<c r="A3"><v>0.15', '<c r="A3" t="d"><v>2026-02-30') },
  ])
    await expect(excelText(workbook(part))).rejects.toThrow()
})
it('decodes OOXML strings exactly once and retains ISO dates', async () => {
  const sheet = files[first]
    .replace('<c r="A1"><v>9007199254740993.05</v>', '<c r="A1" t="inlineStr"><is><t>_x005F_x0041__x0042_</t></is>')
    .replace('<c r="A3"><v>0.15', '<c r="A3" t="d"><v>2026-02-28')
  const result = await excelText(workbook({ [first]: sheet }))
  expect(result).toContain('_x0041_B')
  expect(result).toContain('2026-02-28')
})

it('decodes each inline run exactly once even with separate CDATA chunks', async () => {
  const sheet = files[first].replace(
    '<c r="A3"><v>0.15</v>',
    '<c r="A3" t="inlineStr"><is><r><t>_x00</t></r><r><t>41__x00<![CDATA[42_]]></t></r></is>',
  )
  expect(await excelText(workbook({ [first]: sheet }))).toContain('_x0041_B')
})

function rows(content: string) {
  return workbook({
    [first]: files[first].replace(/<sheetData>.*<\/sheetData>/, '<sheetData>' + content + '</sheetData>'),
  })
}
it('infers omitted addresses across empty, sparse and hidden cells and rows', async () => {
  const body = await excelText(
    rows(
      '<row><c><v>42</v></c><c><v>999</v></c><c/><c><v>4</v></c></row>' +
        '<row/><row r="8" hidden="1"><c><f t="array" ref="A8:A9">X</f></c></row>' +
        '<row><c><v>777</v></c><c r="Z9"/><c><v>27</v></c></row>' +
        '<row r="1048576"><c r="XFC1048576"/><c><v>5</v></c></row>',
    ),
  )
  expect(body.split('\n')).toEqual([
    'シート\t"明細"',
    'A1\t数値\t42',
    'D1\t数値\t4',
    'A9\t数式',
    'AA9\t数値\t27',
    'XFD1048576\t数値\t5',
  ])
})
it.each([
  '<row r=""/>',
  '<row><c r=""/></row>',
  '<row><c r="A3"/></row>',
  '<row><c/><c r="A2"/></row>',
  '<row/><row r="2"/>',
  '<row r="1048576"/><row/>',
  '<row><c r="XFD2"/><c/></row>',
])('rejects invalid references mixed with inferred positions %s', async (tail) => {
  await expect(excelText(rows('<row r="1"><c r="A1"><v>1</v></c></row>' + tail))).rejects.toThrow()
})

it.each(['1', 'true'])('keeps stored rows when zeroHeight=%s hides unused rows', async (flag) => {
  const xml = files[first]
    .replace('<cols>', `<sheetFormatPr defaultRowHeight="15" zeroHeight="${flag}"/><cols>`)
    .replace('<row r="3">', '<row r="3" ht="0">')
  const body = await excelText(workbook({ [first]: xml }))
  expect(body).toContain('A1\t数値\t9007199254740993.05')
  expect(body).not.toContain('333')
  expect(body).not.toContain('0.15')
})
function withChart(state: string, mode = 'Internal', target = 'chartsheets/sheet2.xml') {
  const key = 'xl/_rels/workbook.xml.rels'
  const book = 'xl/workbook.xml'
  const meta = '[Content_Types].xml'
  return workbook({
    [book]: files[book].replace('veryHidden', state),
    [key]: files[key].replace(
      'Type="' + rel + '/worksheet" Target="worksheets/sheet2.xml"',
      `Type="${rel}/chartsheet" TargetMode="${mode}" Target="${target}"`,
    ),
    [meta]: files[meta]
      .replace('worksheets/sheet2.xml', 'chartsheets/sheet2.xml')
      .replace('worksheet+xml"/></Types>', 'chartsheet+xml"/></Types>'),
    'xl/chartsheets/sheet2.xml': `<chartsheet xmlns="${ns}"><sheetViews/></chartsheet>`,
  })
}
it.each(['visible', 'hidden', 'veryHidden'])('ignores %s chart sheets while retaining data sheets', async (state) => {
  expect(await excelText(withChart(state))).toBe(await excelText(workbook()))
})
it('rejects external chart sheet targets and invalid sheet states', async () => {
  await expect(excelText(withChart('hidden', 'External'))).rejects.toThrow()
  await expect(excelText(withChart('bad'))).rejects.toThrow()
})

const workbookRels = 'xl/_rels/workbook.xml.rels'
function targetSheet(target: string, path = first, kind = 'worksheet') {
  const meta = '[Content_Types].xml'
  return workbook({
    [workbookRels]: files[workbookRels].replace('worksheets/sheet1.xml', target),
    [meta]: files[meta].replace('/' + first, '/' + path).replace('worksheet+xml', kind + '+xml'),
    [path]: files[first],
  })
}
it.each([
  ['./worksheets/sheet1.xml', first],
  ['worksheets/tmp/../sheet.1.xml', 'xl/worksheets/sheet.1.xml'],
  ['../data/report.v1.xml', 'data/report.v1.xml'],
  ['/xl/data/sheet.1.xml', 'xl/data/sheet.1.xml'],
])('resolves packaged worksheets at %s', async (target, path) => {
  expect(await excelText(targetSheet(target, path))).toBe(await excelText(workbook()))
})
it('resolves the workbook from the root relationship', async () => {
  const root = '_rels/.rels'
  expect(await excelText(workbook({ [root]: files[root].replace('xl/workbook.xml', './xl/workbook.xml') }))).toBe(
    await excelText(workbook()),
  )
})
it.each([
  'https://example.invalid/xl/worksheets/sheet1.xml',
  '//example.invalid/xl/worksheets/sheet1.xml',
  '../../xl/worksheets/sheet1.xml',
  'worksheets/sheet1.xml#',
  'worksheets/sheet1.xml?',
  'worksheets%2fsheet1.xml',
  'worksheets\\sheet1.xml',
  '../%2e%2e/xl/worksheets/sheet1.xml',
])('rejects non-package worksheet target %s', async (target) => {
  await expect(excelText(targetSheet(target))).rejects.toThrow()
})
it('checks content type and uniqueness after URI resolution', async () => {
  await expect(excelText(targetSheet('./worksheets/sheet1.xml', first, 'chartsheet'))).rejects.toThrow()
  await expect(
    excelText(
      workbook({ [workbookRels]: files[workbookRels].replace('worksheets/sheet2.xml', './worksheets/sheet1.xml') }),
    ),
  ).rejects.toThrow()
})

it('rejects a chart relationship that reuses the package root target', async () => {
  await expect(excelText(withChart('visible', 'Internal', './workbook.xml'))).rejects.toThrow()
})

it('sums saved positions after sequential address inference, hidden cells and a hidden array anchor', async () => {
  const body = await excelText(
    rows(
      '<row><c><v>0.1</v></c><c><v>999</v></c><c/><c><v>0.2</v></c></row>' +
        '<row r="4" hidden="1"><c><f t="array" ref="A4:A5">X</f></c></row>' +
        '<row><c><v>777</v></c><c r="Z5"/><c><v>42</v></c></row>' +
        '<row><c r="AA6" t="inlineStr"><is><t>0004</t></is></c><c><v>9007199254740993</v></c></row>',
    ),
  )
  const sum = (range: string) => sumRange({ body, sheet: '明細', range })
  expect(sum('A1:D1')).toEqual({ total: '0.3', count: 2, ignored: 0 })
  expect(sum('AA5:AB6')).toEqual({ total: '9007199254741035', count: 2, ignored: 1 })
  expect(() => sum('A1:AB6')).toThrow('formula')
  expect(() => sum('B1')).toThrow('empty')
})

it('sums visible rows when zeroHeight only hides unused rows', async () => {
  const xml = files[first].replace('<cols>', '<sheetFormatPr defaultRowHeight="15" zeroHeight="1"/><cols>')
  const body = await excelText(workbook({ [first]: xml }))
  expect(sumRange({ body, range: 'A1:B3', sheet: '明細' })).toEqual({
    total: '9007199254740993.2',
    count: 2,
    ignored: 0,
  })
  expect(() => sumRange({ body, range: 'A2:B2', sheet: '明細' })).toThrow('empty')
})
it.each(['visible', 'veryHidden'])('does not offer a total for a %s chart sheet', async (state) => {
  const body = await excelText(withChart(state))
  expect(sumRange({ body, range: 'A3', sheet: '明細' }).total).toBe('0.15')
  expect(() => sumRange({ body, range: 'A1', sheet: '予備' })).toThrow('format')
})

it('never merges sheet names that differ by whitespace, punctuation or normalization', async () => {
  const book = 'xl/workbook.xml'
  for (const [left, right] of [
    ['明細', '明細 '],
    ['Ａ', 'A'],
    ['明細 (東)', '明細（東）'],
    ['交通費', '交通費&quot;'],
  ] as const) {
    const xml = files[book].replace('明細', left).replace('予備', right).replace('veryHidden', 'visible')
    const body = await excelText(workbook({ [book]: xml }))
    expect(sumRange({ body, range: 'A1', sheet: left }).total).toBe('9007199254740993.05')
    expect(sumRange({ body, range: 'A1', sheet: right.replace('&quot;', '"') }).total).toBe('444')
  }
})
