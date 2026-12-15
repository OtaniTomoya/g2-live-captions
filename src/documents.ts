import type { Content } from 'pdfmake/interfaces'
import type { sessionDocument } from './ui/format'

export type Format = 'pdf' | 'docx'
export type Report = ReturnType<typeof sessionDocument>
export async function renderWord({ title, notes, sections }: Report) {
  const { Document, Paragraph, Bookmark, TextRun, InternalHyperlink, HeadingLevel, Packer } = await import('docx')
  const paragraph = (text: string) =>
    new Paragraph({
      children: text.split(/\r?\n/).map((part, i) => new TextRun({ text: part, break: i ? 1 : 0 })),
      spacing: { after: 100 },
    })
  const children = [
    new Paragraph({ text: title, heading: HeadingLevel.TITLE }),
    ...notes.map(paragraph),
    ...sections.map(
      ({ id, label }) =>
        new Paragraph({
          children: [
            new InternalHyperlink({ anchor: id, children: [new TextRun({ text: label, style: 'Hyperlink' })] }),
          ],
        }),
    ),
    ...sections.flatMap(({ id, label, lines }) => [
      new Paragraph({
        pageBreakBefore: true,
        heading: HeadingLevel.HEADING_1,
        children: [new Bookmark({ id, children: [new TextRun(label)] })],
      }),
      ...lines.map(paragraph),
    ]),
  ]
  return Packer.toBlob(new Document({ creator: '', sections: [{ children }] }))
}

export async function renderPdf({ title, notes, sections }: Report) {
  const { default: pdf } = await import('pdfmake/build/pdfmake.min.js')
  const { default: fonts } = await import('virtual:jp-fonts')
  const index = new Map<string, number>()
  fonts.forEach(([chars], i) => {
    for (const c of chars) index.set(c, i)
  })
  const used = new Set([0])
  let escaped = false
  function runs(value: string) {
    const result: { text: string; font: string }[] = []
    for (const c of value.replace(/\r\n?/g, '\n')) {
      const i = c === '\n' ? 0 : index.get(c)
      if (i === undefined) escaped = true
      const text = i === undefined ? '［U+' + c.codePointAt(0)?.toString(16).toUpperCase() + '］' : c
      const font = 'JP' + (i ?? 0)
      used.add(i ?? 0)
      const last = result.at(-1)
      if (last?.font === font) last.text += text
      else result.push({ font, text })
    }
    return result
  }
  const content: Content[] = [
    { text: runs(title), fontSize: 21, marginBottom: 20 },
    ...notes.map((note) => ({ text: runs(note), marginBottom: 10 })),
  ]
  const accent = '#155F78'
  for (const { id, label } of sections)
    content.push({ text: runs(label), linkToDestination: id, color: accent, marginTop: 12 })
  for (const { id, label, lines } of sections) {
    content.push({ text: runs(label), ...{ id }, pageBreak: 'before', fontSize: 18, color: accent, marginBottom: 16 })
    for (const line of lines) content.push({ text: runs(line || ' '), marginBottom: 4 })
  }
  if (escaped)
    content.splice(1, 0, {
      text: runs('表示できない文字は［U+文字コード］で示しました。元の文字はWord形式で確認できます。'),
      marginBottom: 10,
    })
  for (const i of used) {
    const face = fonts[i]
    if (!face) throw Error()
    const name = 'JP' + i
    const file = name + '.woff'
    const data = await face[1]()
    pdf.addVirtualFileSystem({ [file]: data.slice(data.indexOf(',') + 1) })
    pdf.addFonts({ [name]: { normal: file } })
  }
  return pdf.createPdf({ defaultStyle: { font: 'JP0', fontSize: 11, lineHeight: 1.25 }, content }).getBlob()
}
