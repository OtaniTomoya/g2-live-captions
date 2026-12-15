import { strFromU8, unzipSync } from 'fflate'
import pdf from 'pdfmake/build/pdfmake.min.js'
import { expect, it, vi } from 'vitest'
import { renderPdf, renderWord } from '../src/documents'

const report = {
  title: '会話',
  notes: ['確認'],
  sections: [{ id: 'transcript', label: '文字起こし', lines: ['髙﨑神 𠮷野 💬 한국어'] }],
}
it('builds a local PDF with Japanese fallback fonts and internal destinations', async () => {
  const create = vi.spyOn(pdf, 'createPdf')
  const blob = await renderPdf(report)
  const content = JSON.stringify(create.mock.calls[0]?.[0].content)
  create.mockRestore()
  expect(content).toContain('表示できない文字')
  expect(content).toContain('［U+1F4AC］')
  for (const c of '髙﨑神𠮷野') expect(content).toContain(c)
  const data = await blob.text()
  expect(data.startsWith('%PDF')).toBe(true)
  expect(data).toContain('/GoTo')
  expect(data).toContain('transcript')
  expect(data).not.toContain('/URI')
})
it('builds a Word package', async () => {
  const blob = await renderWord(report)
  expect(await blob.slice(0, 2).text()).toBe('PK')
  const files = unzipSync(new Uint8Array(await blob.arrayBuffer()))
  const xml = strFromU8(files['word/document.xml']!)
  expect(xml).toContain('髙﨑神 𠮷野 💬 한국어')
  expect(xml).toContain('w:anchor="transcript"')
  expect(xml).toContain('w:name="transcript"')
})
