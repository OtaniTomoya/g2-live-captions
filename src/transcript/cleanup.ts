import { correction, type SegmentRow } from '../db'
import { replaceEvery } from '../session-chat'

const hesitation = /^(?:えーと|えーっと|ええと|えっと|あのー|あのう)$/u

export function removeFillers(source: string, english = false) {
  const parts = source.split(/([ 、,，　]+)/u)
  let count = 0
  let end = parts.length - 1
  const punctuation = parts[end]?.match(/[。.!?！？]$/u)?.[0] ?? ''
  if (punctuation) parts[end] = (parts[end] ?? '').slice(0, -1)
  if (!parts[end]) end -= 2
  function filler(i: number) {
    const word = parts[i] ?? ''
    return (
      hesitation.test(word) ||
      (english && (/^[Uu]hm?$/u.test(word) || (/^[Uu]m$/u.test(word) && /^[,，、]/u.test(parts[i + 1] ?? ''))))
    )
  }
  while (end > 0 && filler(end)) {
    count++
    end -= 2
  }
  if (end < 0 || (end === 0 && filler(0))) return null
  if (count) parts.length = end + 1
  parts[parts.length - 1] += punctuation
  for (let i = 0; i < end; i += 2) {
    if (!filler(i)) continue
    parts[i] = ''
    parts[i + 1] = ''
    count++
  }
  if (!count) return null
  const result = correction.safeParse(parts.join(''))
  return result.success && /[\p{L}\p{N}\p{S}]/u.test(result.data) ? { text: result.data, count } : null
}

export type Suggestion = { turn: number; row: SegmentRow; before: string; after: string; count: number }
export function suggestions(
  rows: SegmentRow[],
  term?: { before: string; after: string },
  english = false,
): Suggestion[] {
  if (term)
    return replaceEvery(rows, term.before, term.after).map(({ turn, count, edit }) => {
      const row = rows[turn - 1]
      if (!row || !edit.editedText) throw new Error('invalid change')
      return { turn, row, before: row.editedText ?? row.text, after: edit.editedText, count }
    })
  return rows.flatMap((row, index) => {
    const before = row.editedText ?? row.text
    const clean = removeFillers(before, english)
    return clean ? [{ turn: index + 1, row, before, after: clean.text, count: clean.count }] : []
  })
}
