import { expect, it } from 'vitest'
import { renderPdf, renderWord } from '../src/documents'

const report = {
  title: '会話',
  notes: ['確認'],
  sections: [{ id: 'transcript', label: '文字起こし', lines: ['髙﨑神 𠮷野 💬 한국어'] }],
}
it('builds a local PDF with Japanese fallback fonts and internal destinations', async () => {
  const blob = await renderPdf(report)
  const data = await blob.text()
  expect(data.startsWith('%PDF')).toBe(true)
  expect(data).toContain('/GoTo')
  expect(data).toContain('transcript')
  expect(data).not.toContain('/URI')
})
it('builds a Word package', async () => {
  const blob = await renderWord(report)
  expect(await blob.slice(0, 2).text()).toBe('PK')
  expect(await blob.text()).toContain('word/document.xml')
})
