import { correction, type SegmentRow } from '../db'
import { replaceEvery } from '../session-chat'

const hesitation = /^(?:えーと|ええと|えっと|あのー|[Uu]hm?|[Uu]m)$/u

export function removeFillers(source: string) {
  const parts = source.split(/([ 、,，　]+)/u)
  let count = 0
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (!hesitation.test(parts[i] ?? '')) continue
    parts[i] = ''
    parts[i + 1] = ''
    count++
  }
  if (!count) return null
  const result = correction.safeParse(parts.join(''))
  return result.success && /[\p{L}\p{N}\p{S}]/u.test(result.data) ? { text: result.data, count } : null
}

export type Suggestion = { turn: number; row: SegmentRow; before: string; after: string; count: number }
export function suggestions(rows: SegmentRow[], term?: { before: string; after: string }): Suggestion[] {
  if (term)
    return replaceEvery(rows, term.before, term.after).map(({ turn, count, edit }) => {
      const row = rows[turn - 1]
      if (!row || !edit.editedText) throw new Error('invalid change')
      return { turn, row, before: row.editedText ?? row.text, after: edit.editedText, count }
    })
  return rows.flatMap((row, index) => {
    const before = row.editedText ?? row.text
    const clean = removeFillers(before)
    return clean ? [{ turn: index + 1, row, before, after: clean.text, count: clean.count }] : []
  })
}
