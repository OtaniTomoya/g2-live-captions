import { strToU8, zipSync } from 'fflate'
import { expect, it } from 'vitest'
import { pptxNotes } from '../src/pptx-notes'

const p = 'http://schemas.openxmlformats.org/presentationml/2006/main'
const a = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const pack = 'http://schemas.openxmlformats.org/package/2006/relationships'
const types = 'application/vnd.openxmlformats-officedocument.presentationml.'
const attr = `xmlns:p="${p}" xmlns:a="${a}" xmlns:r="${rel}"`
const presentation = 'ppt/presentation.xml'
const slide = 'ppt/slides/slide2.xml'
const notes = 'ppt/notesSlides/notesSlide8.xml'
const back = 'ppt/notesSlides/_rels/notesSlide8.xml.rels'
const forward = 'ppt/slides/_rels/slide2.xml.rels'
const order = 'ppt/_rels/presentation.xml.rels'
const relation = (kind: string, target: string, id = 'r1') =>
  `<Relationship Id="${id}" Type="${rel}/${kind}" Target="${target}"/>`
const rels = (body: string) => `<Relationships xmlns="${pack}">${body}</Relationships>`
const shape = (kind: string, content: string) =>
  `<p:sp><p:nvSpPr><p:nvPr><p:ph type="${kind}"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${content}</a:t></a:r></a:p></p:txBody></p:sp>`
const parts = {
  [presentation]: 'presentation.main',
  [slide]: 'slide',
  'ppt/slides/slide1.xml': 'slide',
  [notes]: 'notesSlide',
}
const files = {
  '[Content_Types].xml': `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${Object.entries(
    parts,
  )
    .map(([path, type]) => `<Override PartName="/${path}" ContentType="${types}${type}+xml"/>`)
    .join('')}</Types>`,
  '_rels/.rels': rels(relation('officeDocument', presentation)),
  [presentation]: `<p:presentation ${attr}><p:sldIdLst><p:sldId id="257" r:id="r2"/><p:sldId id="256" r:id="r1"/></p:sldIdLst></p:presentation>`,
  [order]: rels(relation('slide', './slides/slide1.xml') + relation('slide', '/ppt/slides/slide2.xml', 'r2')),
  [slide]: `<p:sld ${attr}><p:cSld><p:spTree>${shape('body', 'スライド本文')}</p:spTree></p:cSld></p:sld>`,
  'ppt/slides/slide1.xml': `<p:sld ${attr}/>`,
  [forward]: rels(
    relation('notesSlide', '../notesSlides/notesSlide8.xml') +
      relation('hyperlink', 'https://example.invalid', 'r3').replace(
        '<Relationship ',
        '<Relationship TargetMode="External" ',
      ),
  ),
  [back]: rels(relation('slide', '../slides/slide2.xml')),
  [notes]: `<p:notes ${attr}><p:cSld><p:spTree>${shape('hdr', '資料名')}${shape('body', '最初</a:t></a:r><a:r><a:t>の話題</a:t></a:r><a:br/><a:r><a:t>補足</a:t></a:r></a:p><a:p><a:r><a:t>次の段落')}${shape('sldNum', '42')}</p:spTree></p:cSld></p:notes>`,
}
function deck(patch: Record<string, string> = {}) {
  return new Blob([
    Uint8Array.from(
      zipSync(Object.fromEntries(Object.entries({ ...files, ...patch }).map(([k, v]) => [k, strToU8(v)]))),
    ),
  ])
}
it('keeps deck order, body runs, breaks and missing notes without including other shapes', async () => {
  expect(await pptxNotes(deck())).toEqual(['最初の話題\n補足\n次の段落', ''])
})
it.each([
  [back, rels(relation('slide', '../slides/slide1.xml'))],
  [forward, rels(relation('notesSlide', '../../../ppt/notesSlides/notesSlide8.xml'))],
  [forward, files[forward].replace('../notesSlides/', '../notesSlides%2f')],
  [forward, files[forward].replace('Id="r1"', 'Id="r1" TargetMode="External"')],
  [back, rels(relation('slide', '../slides/slide2.xml') + relation('slide', '../slides/slide1.xml', 'r2'))],
  [slide, files[slide].replace('<p:sld ', '<p:sld show="0" ')],
  [presentation, files[presentation].replace('r:id="r2"', 'r:id="r1"')],
  [notes, files[notes].replace('</p:spTree>', shape('body', '別のノート') + '</p:spTree>')],
  [notes, files[notes].replace('最初', 'https://example.invalid/')],
  [notes, files[notes].replace('最初', 'あ'.repeat(4097))],
  [notes, '<!DOCTYPE notes>' + files[notes]],
  [
    notes,
    files[notes].replace(
      '<p:nvPr><p:ph type="body"',
      '<p:cNvPr id="9" name="非表示" hidden="1"/><p:nvPr><p:ph type="body"',
    ),
  ],
  [notes, files[notes].replace('最初', '</a:t></a:r><a:fld id="field"><a:t>動的な内容</a:t></a:fld><a:r><a:t>最初')],
  [notes, files[notes].replace('次の段落', 'あ'.repeat(4096))],
  ['ppt/vbaProject.bin', 'x'],
] as const)('rejects unsafe or ambiguous input in %s', async (path, xml) => {
  await expect(pptxNotes(deck({ [path]: xml }))).rejects.toThrow()
})

it('accepts strict OOXML namespaces and Unicode split across runs', async () => {
  const strict = Object.fromEntries(
    Object.entries(files).map(([key, xml]) => [
      key,
      xml
        .replaceAll(p, 'http://purl.oclc.org/ooxml/presentationml/main')
        .replaceAll(a, 'http://purl.oclc.org/ooxml/drawingml/main')
        .replaceAll(rel, 'http://purl.oclc.org/ooxml/officeDocument/relationships')
        .replace('最初', 'か')
        .replace('の話題', '\u3099っこう'),
    ]),
  )
  expect(await pptxNotes(deck(strict))).toEqual(['か\u3099っこう\n補足\n次の段落', ''])
})
it('keeps a missing body empty even when header and page placeholders contain text', async () => {
  expect(await pptxNotes(deck({ [notes]: files[notes].replace('type="body"', 'type="ftr"') }))).toEqual(['', ''])
})
it('rejects a credential split across runs', async () => {
  const xml = files[notes].replace('最初', 'sk-').replace('の話題', 'test-example1234')
  await expect(pptxNotes(deck({ [notes]: xml }))).rejects.toThrow()
})
it('counts line breaks toward the size limit even in an empty body', async () => {
  const xml = files[notes].replace(
    /<p:txBody>.*?<\/p:txBody>/g,
    '<p:txBody><a:p>' + '<a:br/>'.repeat(4097) + '</a:p></p:txBody>',
  )
  await expect(pptxNotes(deck({ [notes]: xml }))).rejects.toThrow()
})
it.each(['0x100', '2.56e2'])('rejects a non-decimal slide ID %s', async (value) => {
  await expect(
    pptxNotes(deck({ [presentation]: files[presentation].replace('id="256"', `id="${value}"`) })),
  ).rejects.toThrow()
})
it.each(['run', 'body'])('does not discard an alternate %s in speaker notes', async (kind) => {
  const wrap = (content: string) =>
    `<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice Requires="a">${content}</mc:Choice><mc:Fallback>${content}</mc:Fallback></mc:AlternateContent>`
  const body = shape('body', '実施</a:t></a:r><a:r><a:t>しない</a:t></a:r><a:r><a:t>方針')
  const note = kind === 'body' ? wrap(body) : body.replace('<a:r><a:t>しない</a:t></a:r>', wrap)
  const xml = `<p:notes ${attr}><p:cSld><p:spTree>${note}</p:spTree></p:cSld></p:notes>`
  await expect(pptxNotes(deck({ [notes]: xml }))).rejects.toThrow()
})
