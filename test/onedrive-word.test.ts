import { strFromU8, unzipSync } from 'fflate'
import { expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { oneDriveReport, oneDriveWord } from '../src/onedrive-word'
import { EXPORT_NOTICE } from '../src/ui/format'

const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const session = { id: crypto.randomUUID(), endedAt: 15, modeName: '非公開モード' }
const rows = [{ id: 1, sessionId: session.id, at: 1, speaker: 'self' as const, text: '非公開の発言' }]
const sources = [{ id: 1, start: 0, quote: '非公開' }]
const recap = {
  sessionId: session.id,
  count: 1,
  revision: 0,
  points: [
    { kind: 'action' as const, text: '日程を確認', sources },
    { kind: 'key' as const, text: '例 <案> & 𠮷', sources },
  ],
}
it('renders only the reviewed outline with local links', async () => {
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(Error())
  try {
    const blob = await oneDriveWord(new AbortController().signal, settings, session, recap, rows)
    expect(blob).toBeDefined()
    const parts = unzipSync(new Uint8Array(await blob!.arrayBuffer()))
    const xml = strFromU8(parts['word/document.xml']!)
    for (const text of [
      EXPORT_NOTICE,
      '会話の要約（AIの提案）',
      '☐ 日程を確認',
      '• 例 &lt;案&gt; &amp; 𠮷',
      'w:anchor="section_0"',
    ])
      expect(xml).toContain(text)
    for (const part of Object.values(parts)) {
      const content = strFromU8(part)
      for (const value of ['非公開', session.id, 'TargetMode="External"']) expect(content).not.toContain(value)
    }
    expect(network).not.toHaveBeenCalled()
  } finally {
    network.mockRestore()
  }
})
it('stops before packaging ineligible or cancelled content', async () => {
  expect(oneDriveReport({ ...settings, privateMode: true }, session, recap, rows)).toBeUndefined()
  expect(oneDriveReport(settings, session, { ...recap, revision: 1 }, rows)).toBeUndefined()
  expect(oneDriveReport(settings, session, recap, [])).toBeUndefined()
  await expect(oneDriveWord(AbortSignal.abort(), settings, session, recap, rows)).rejects.toMatchObject({
    name: 'AbortError',
  })
  const controller = new AbortController()
  const result = oneDriveWord(controller.signal, settings, session, recap, rows)
  controller.abort()
  await expect(result).rejects.toMatchObject({ name: 'AbortError' })
})

it.each(['例\uFFFE案', '例\uFFFF案'])('refuses invalid XML text before creating a Word document %#', async (text) => {
  const invalid = { ...recap, points: [{ kind: 'action' as const, text, sources }] }
  expect(oneDriveReport(settings, session, invalid, rows)).toBeUndefined()
  await expect(oneDriveWord(new AbortController().signal, settings, session, invalid, rows)).resolves.toBeUndefined()
})
