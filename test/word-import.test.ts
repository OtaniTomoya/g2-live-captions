import { strToU8, zipSync } from 'fflate'
import { expect, it } from 'vitest'
import { wordText } from '../src/word-import'

const ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const types =
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
const run = (text: string) => '<w:r><w:t>' + text + '</w:t></w:r>'
const para = (text: string) => '<w:p>' + run(text) + '</w:p>'
function fixture(content: string, meta = types, prolog = '', extra: Record<string, Uint8Array> = {}) {
  return new Blob([
    zipSync({
      '[Content_Types].xml': strToU8(meta),
      'word/document.xml': strToU8(
        prolog + '<w:document xmlns:w="' + ns + '"><w:body>' + content + '</w:body></w:document>',
      ),
      ...extra,
      'word/comments.xml': strToU8(para('コメント')),
    }).slice().buffer,
  ])
}
it('§82 keeps paragraphs, literal text, links as labels only and tabular rows', async () => {
  const body =
    '<w:p>' +
    run('資料&amp;') +
    '<w:hyperlink>' +
    run('説明') +
    '</w:hyperlink><w:del>' +
    run('削除') +
    '</w:del><w:r><w:rPr><w:vanish/></w:rPr><w:t>非表示</w:t></w:r></w:p><w:tbl><w:tr><w:tc>' +
    para('品目') +
    '</w:tc><w:tc>' +
    para('合計') +
    '</w:tc></w:tr></w:tbl>'
  expect(await wordText(fixture(body))).toBe('資料&説明\n品目\t合計')
})
it.each([
  fixture('<w:p>'),
  fixture(para('文'), types.replace('document.main', 'template.main')),
  fixture(para('文'), types, '<!DOCTYPE x>'),
  fixture(para('文'.repeat(360000))),
  fixture(para(' ')),
])('§82 rejects malformed, non-document, DTD, oversized and empty text %#', async (blob) => {
  await expect(wordText(blob)).rejects.toThrow()
})
it('§82 reads the app’s own exported document, including headings, line breaks and supplementary characters', async () => {
  const { renderWord } = await import('../src/documents')
  const body = await wordText(
    await renderWord({
      title: '会話',
      notes: ['確認'],
      sections: [{ id: 'transcript', label: '文字起こし', lines: ['𠮷野 & 会話\n二行目'] }],
    }),
  )
  expect(body).toBe('会話\n確認\n文字起こし\n文字起こし\n𠮷野 & 会話\n二行目')
})
it('§82 distinguishes inserted text, deleted text, direct hiding, explicit visibility and inherited hiding', async () => {
  const { Document, Packer, Paragraph, TextRun, DeletedTextRun, InsertedTextRun } = await import('docx')
  const rev = { id: 1, author: 'sample', date: '2026-01-01T00:00:00Z' }
  const children = [
    new TextRun({ text: '表示' }),
    new DeletedTextRun({ ...rev, text: '旧' }),
    new InsertedTextRun({ ...rev, id: 2, text: '新' }),
    new TextRun({ text: '隠す', vanish: true }),
    new TextRun({ text: '再表示', vanish: false }),
    new TextRun({ text: '非表示スタイル', style: 'HiddenChild' }),
  ]
  const blob = await Packer.toBlob(
    new Document({
      styles: {
        characterStyles: [
          { id: 'Hidden', name: 'hidden', run: { vanish: true } },
          { id: 'HiddenChild', name: 'child', basedOn: 'Hidden' },
        ],
      },
      sections: [{ children: [new Paragraph({ children })] }],
    }),
  )
  expect(await wordText(blob)).toBe('表示新再表示')
})
it('retains blank outer table cells and leading whitespace', async () => {
  const cell = (s: string) => '<w:tc>' + para(s) + '</w:tc>'
  expect(await wordText(fixture('<w:tbl><w:tr>' + cell('') + cell('  項目') + cell('') + '</w:tr></w:tbl>'))).toBe(
    '\t  項目\t',
  )
})
it('rejects excessive XML depth, invalid ZIP data and oversized input', async () => {
  await expect(wordText(fixture('<w:sdt>'.repeat(130) + para('本文') + '</w:sdt>'.repeat(130)))).rejects.toThrow()
  await expect(wordText(new Blob(['bad']))).rejects.toThrow()
  await expect(wordText(new Blob([new Uint8Array(16 * 1024 * 1024 + 1)]))).rejects.toThrow()
})
it.each(['crc', 'short', 'large'])('rejects a changed ZIP declaration %s', async (kind) => {
  const data = zipSync({
    'word/document.xml': strToU8('<w:document xmlns:w="' + ns + '"><w:body>' + para('合成') + '</w:body></w:document>'),
    '[Content_Types].xml': strToU8(types),
  })
  const b = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const cd = b.getUint32(data.length - 6, true)
  const value = kind === 'large' ? 8388609 : 1
  b.setUint32(kind === 'crc' ? 16 : 22, value, true)
  b.setUint32(cd + (kind === 'crc' ? 16 : 24), value, true)
  await expect(wordText(new Blob([data.slice().buffer]))).rejects.toThrow()
})
it('omits tracked deletions of entire table rows and cells even when they contain ordinary text runs', async () => {
  const row = (metadata: string, text: string) => '<w:tr>' + metadata + '<w:tc>' + para(text) + '</w:tc></w:tr>'
  const table =
    '<w:tbl>' +
    row('<w:trPr><w:del w:id="1"/></w:trPr>', '取り消した行') +
    row('', '残す行') +
    '<w:tr><w:tc><w:tcPr><w:cellDel w:id="2"/></w:tcPr>' +
    para('取り消したセル') +
    '</w:tc><w:tc>' +
    para('残すセル') +
    '</w:tc></w:tr></w:tbl>'
  expect(await wordText(fixture(table))).toBe('残す行\n残すセル')
})
const stylesMeta = (path: string) =>
  types.replace(
    '</Types>',
    `<Override PartName="/word/${path}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`,
  )
const stylesXml = strToU8(
  `<w:styles xmlns:w="${ns}"><w:style w:type="character" w:styleId="A"><w:rPr><w:vanish/></w:rPr></w:style><w:style w:type="character" w:styleId="B"><w:basedOn w:val="A"/><w:rPr><w:vanish/></w:rPr></w:style></w:styles>`,
)
const styled = (key: string, more = '') =>
  `<w:r><w:rPr><w:rStyle w:val="${key}"/>${more}</w:rPr><w:t>${key}</w:t></w:r>`
it('honors direct visibility and inherited toggles', async () => {
  const doc = '<w:p>' + run('冒頭') + styled('A') + styled('A', '<w:vanish w:val="0"/>') + styled('B') + '</w:p>'
  expect(await wordText(fixture(doc, stylesMeta('styles.xml'), '', { 'word/styles.xml': stylesXml }))).toBe('冒頭AB')
})
it.each(['missing', 'alternate', 'unresolved', 'duplicate'])('rejects ambiguous visibility %s', async (why) => {
  const path = why === 'alternate' ? 'styles2.xml' : 'styles.xml'
  const note =
    why === 'duplicate'
      ? '<w:r><w:rPr><w:vanish w:val="1" w:val="0"/></w:rPr><w:t>隠す</w:t></w:r>'
      : styled(why === 'unresolved' ? 'C' : 'A')
  await expect(
    wordText(
      fixture(
        '<w:p>' + run('例') + note + '</w:p>',
        stylesMeta(path),
        '',
        why === 'missing' ? {} : { ['word/' + path]: stylesXml },
      ),
    ),
  ).rejects.toThrow()
})
it('does not expose nested field values in an outer instruction spanning paragraphs', async () => {
  const field = (k: string) => `<w:r><w:fldChar w:fldCharType="${k}"/></w:r>`
  const body =
    '<w:p>' +
    field('begin') +
    field('begin') +
    field('separate') +
    run('内部値') +
    field('end') +
    '</w:p><w:p>' +
    field('separate') +
    run('結果') +
    field('end') +
    '</w:p>'
  expect(await wordText(fixture(body))).toBe('結果')
  await expect(wordText(fixture(para('冒頭') + '<w:p>' + field('begin') + run('内部値') + '</w:p>'))).rejects.toThrow()
})
it('ignores prior run properties in a tracked change to a derived style', async () => {
  const history = strToU8(
    `<w:styles xmlns:w="${ns}"><w:style w:type="character" w:styleId="A"><w:rPr><w:vanish/></w:rPr></w:style><w:style w:type="character" w:styleId="B"><w:basedOn w:val="A"/><w:rPr><w:rPrChange w:id="1"><w:rPr><w:vanish/></w:rPr></w:rPrChange></w:rPr></w:style></w:styles>`,
  )
  expect(
    await wordText(
      fixture('<w:p>' + run('表示') + styled('B') + '</w:p>', stylesMeta('styles.xml'), '', {
        'word/styles.xml': history,
      }),
    ),
  ).toBe('表示')
})
it('rejects conflicting content types for a single style part', async () => {
  const meta = stylesMeta('styles.xml').replace(
    '</Types>',
    '<Override PartName="/word/styles.xml" ContentType="application/xml"/></Types>',
  )
  await expect(wordText(fixture(para('例'), meta, '', { 'word/styles.xml': stylesXml }))).rejects.toThrow()
})
