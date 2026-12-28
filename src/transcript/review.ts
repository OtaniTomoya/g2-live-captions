import { z } from 'zod'
import type { Participant, SegmentRow } from '../db'
import { readJson, type Turn } from '../recap'
import { editWire, proposeEdits } from '../session-chat'

export const termPrompt =
  '今回はpointsと同じ階層にeditsも含めてください。用語の誤認識があり、同じ区間の別発言に正しい表記がある場合だけ、最大3件の訂正候補を示します。editsは [{"turn":1,"before":"誤認識の原文","after":"別発言の用語"}] の形式で、各語は2〜40字、対象発言に一度だけ現れるもの。人名、識別子、数字、日付は対象外。判断できなければ空配列。要約の引用は変更しません。'
const word = z
  .string()
  .min(2)
  .max(40)
  .regex(/^[\p{L}\p{M}ー]+$/u)
export const termProposal = editWire.shape.edits.element.extend({ before: word, after: word })
const proposals = z.array(termProposal).max(3)
const extraction = z.strictObject({ points: z.unknown(), edits: z.unknown().optional() })
export type Term = { turn: number; before: string; after: string; evidence: number }
export async function extractTerms(raw: string, speech: Turn[], rows: SegmentRow[], terms: Term[]) {
  const { points, edits } = extraction.parse(readJson(raw))
  const parsed = proposals.safeParse(edits)
  if (parsed.success)
    for (const item of parsed.data) {
      if (terms.length >= 32 || terms.some((t) => t.turn === item.turn)) continue
      const proof = speech.find((t) => t.turn !== item.turn && t.text.includes(item.after))
      if (!proof) continue
      try {
        await proposeEdits(rows, [speech], async () => JSON.stringify({ edits: [item] }))
        terms.push({ ...item, evidence: proof.turn })
      } catch {
        /* Ignore an ambiguous suggestion without losing a supported recap. */
      }
    }
  return JSON.stringify({ points })
}

export function speakerWarnings(people: readonly Participant[], rows: SegmentRow[]) {
  if (people.length < 3) return []
  const wearer = new Set<string>(),
    others = new Set<string>()
  for (const row of rows) {
    if (row.participantId && row.speaker !== 'unknown')
      (row.speaker === 'self' ? wearer : others).add(row.participantId)
  }
  return rows.flatMap((row, i) => {
    const id = row.participantId
    const reason = !id
      ? '参加者が未割り当てです'
      : row.speaker === 'unknown'
        ? '元の話者が不明です'
        : wearer.has(id) && others.has(id)
          ? '同じ参加者に自分と相手の発言があります'
          : row.speaker === 'self' && wearer.size > 1
            ? '自分の発言が複数の参加者に分かれています'
            : ''
    return reason ? [{ reason, turn: i + 1, row }] : []
  })
}
