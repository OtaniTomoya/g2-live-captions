import { type Report, renderWord } from './documents'
import { driveOutline } from './drive-doc'
import { EXPORT_NOTICE } from './ui/format'

export function oneDriveReport(...source: Parameters<typeof driveOutline>): Report | undefined {
  const outline = driveOutline(...source)
  if (!outline || outline.some((section) => section.items.some((item) => /[\uFFFE\uFFFF]/u.test(item)))) return
  return {
    title: '会話の要約（AIの提案）',
    notes: [EXPORT_NOTICE],
    sections: outline.map(({ heading, items, checkbox }, i) => ({
      id: 'section_' + i,
      label: heading,
      lines: items.map((text) => (checkbox ? '☐ ' : '• ') + text),
    })),
  }
}
export async function oneDriveWord(signal: AbortSignal, ...source: Parameters<typeof driveOutline>) {
  signal.throwIfAborted()
  const report = oneDriveReport(...source)
  if (!report) return
  const blob = await renderWord(report)
  signal.throwIfAborted()
  return blob
}
