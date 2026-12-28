import { z } from 'zod'
import { backupCredential } from './backup-credential'
import type { Settings } from './config'
import type { SegmentRow, SessionRow } from './db'
import { type Recap, responseSchema, validQuote } from './recap'
import { recapLabels } from './ui/format'

const point = responseSchema.shape.points.unwrap().pick({ kind: true, text: true })
const sections = ['overview', 'key', 'decision', 'action', 'uncertain'] as const
export function driveOutline(
  settings: Settings,
  session: Pick<SessionRow, 'id' | 'endedAt' | 'saveIncomplete' | 'transcriptRevision'>,
  recap: Pick<Recap, 'count' | 'sessionId' | 'revision' | 'incomplete' | 'interrupted' | 'points'>,
  rows: readonly SegmentRow[],
) {
  if (
    settings.privateMode ||
    !session.endedAt ||
    session.saveIncomplete ||
    session.id !== recap.sessionId ||
    (session.transcriptRevision ?? 0) !== recap.revision ||
    recap.incomplete ||
    recap.interrupted ||
    recap.count !== rows.length ||
    rows.some(
      (row) =>
        !Number.isSafeInteger(row.id) || (row.id ?? 0) < 1 || row.sessionId !== session.id || row.source !== undefined,
    )
  )
    return
  const sources = new Map(rows.map((row) => [row.id, row.editedText ?? row.text]))
  if (sources.size !== recap.count) return
  const points = z
    .array(
      point.extend({
        sources: z
          .array(
            z.object({ id: z.int().positive(), start: z.int().nonnegative(), quote: z.string().max(240).regex(/\S/) }),
          )
          .min(1)
          .max(6),
      }),
    )
    .min(1)
    .max(32)
    .safeParse(recap.points)
  if (!points.success) return
  for (const p of points.data) {
    if (
      !p.sources.every(({ id, start, quote }) => {
        const speech = sources.get(id)
        return speech !== undefined && speech.slice(start, start + quote.length) === quote && validQuote(speech, quote)
      })
    )
      return
  }
  const outline = sections.flatMap((kind) => {
    const items = points.data.filter((p) => p.kind === kind).map((p) => p.text.replace(/\s+/gu, ' '))
    return items.length ? [{ heading: recapLabels[kind], items, checkbox: kind === 'action' }] : []
  })
  const text = outline.flatMap((section) => section.items).join('\n')
  if (
    /[\p{Bidi_Control}\p{Cs}\p{Cc}\ue000-\uf8ff]/u.test(text.replaceAll('\n', '')) ||
    backupCredential(text, settings)
  )
    return
  return outline
}

export function driveUpdate(
  outline: NonNullable<ReturnType<typeof driveOutline>>,
  requiredRevisionId: string,
  endIndex: number,
  tabId: string,
) {
  if (!tabId || !requiredRevisionId || !Number.isSafeInteger(endIndex) || endIndex < 2 || !outline.length)
    throw Error('文書の状態を確認できません。')
  let text = '会話の要約（AIの提案）'
  const heading = (startIndex: number, endIndex: number, namedStyleType: string) => ({
    updateParagraphStyle: {
      range: { tabId, startIndex, endIndex },
      paragraphStyle: { namedStyleType },
      fields: 'namedStyleType',
    },
  })
  const headings = [heading(1, text.length + 1, 'HEADING_1')]
  const lists = []
  for (const section of outline) {
    const titleStart = text.length + 2
    text += '\n' + section.heading
    headings.push(heading(titleStart, text.length + 1, 'HEADING_2'))
    const startIndex = text.length + 2
    text += '\n' + section.items.join('\n')
    lists.push({
      createParagraphBullets: {
        range: { tabId, startIndex, endIndex: text.length + 1 },
        bulletPreset: section.checkbox ? 'BULLET_CHECKBOX' : 'BULLET_DISC_CIRCLE_SQUARE',
      },
    })
  }
  return {
    writeControl: { requiredRevisionId },
    requests: [
      ...(endIndex > 2 ? [{ deleteContentRange: { range: { tabId, startIndex: 1, endIndex: endIndex - 1 } } }] : []),
      { insertText: { location: { tabId, index: 1 }, text } },
      { deleteParagraphBullets: { range: { tabId, startIndex: 1, endIndex: text.length + 1 } } },
      {
        updateTextStyle: {
          range: { tabId, startIndex: 1, endIndex: text.length + 1 },
          textStyle: {},
          fields:
            'bold,italic,underline,strikethrough,link,fontSize,weightedFontFamily,foregroundColor,backgroundColor',
        },
      },
      heading(1, text.length + 1, 'NORMAL_TEXT'),
      ...headings,
      ...lists.reverse(),
    ],
  }
}
