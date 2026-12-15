import { strFromU8, unzipSync } from 'fflate'
import pdf from 'pdfmake/build/pdfmake.min.js'
import { expect, it, vi } from 'vitest'
import type { SegmentRow } from '../src/db'
import { renderPdf, renderWord } from '../src/documents'
import { sessionDocument, sessionText } from '../src/ui/format'
import { session } from './helpers/lifecycle'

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

it('exports only assigned participant names and corrected speech in all formats', async () => {
  const saved = {
    ...session('a'),
    endedAt: 200,
    transcriptRevision: 2,
    participants: [
      { id: 'a', name: '司会&記録' },
      { id: 'b', name: '参加者<二>' },
      { id: 'c', name: '未割当の氏名' },
    ],
  }
  const speech: SegmentRow[] = [
    { sessionId: 'a', id: 1, at: 10, speaker: 'other', text: '旧発言', editedText: '新発言', participantId: 'a' },
    { sessionId: 'a', id: 2, at: 10, speaker: 'other', text: '次の発言', participantId: 'b' },
    { sessionId: 'a', id: 3, at: 20, speaker: 'unknown', text: '未確定の話者' },
  ]
  const minutes = [{ at: 25, kind: 'topic' as const, text: '元の要約', answer: '' }]
  const text = sessionText(saved, speech, [], minutes)
  const document = sessionDocument(saved, speech, [], minutes, false)
  const transcript = document.sections.find((s) => s.id === 'transcript')!.lines.join('\n')
  for (const result of [text, transcript]) {
    expect.soft(result).toContain('司会&記録')
    expect.soft(result).toContain('参加者<二>')
    expect.soft(result).toContain('新発言')
    expect.soft(result).toContain('話者不明')
    expect.soft(result).not.toContain('未割当の氏名')
    expect.soft(result).not.toContain('旧発言')
  }
  expect.soft(text).toContain('編集前')
  expect.soft(document.notes.join('')).toContain('編集前')
  const files = unzipSync(new Uint8Array(await (await renderWord(document)).arrayBuffer()))
  const xml = strFromU8(files['word/document.xml']!)
  expect.soft(xml).toContain('司会&amp;記録')
  expect.soft(xml).toContain('参加者&lt;二&gt;')
  expect.soft(xml).not.toContain('旧発言')
  const create = vi.spyOn(pdf, 'createPdf')
  try {
    await renderPdf(document)
    const content = JSON.stringify(create.mock.calls[0]?.[0].content)
    expect(content).toContain('新発言')
    expect(content).not.toContain('旧発言')
  } finally {
    create.mockRestore()
  }
})
