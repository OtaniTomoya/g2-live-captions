import { matcher } from './history-terms'
export type ReferenceInput = { query: string; files: { title: string; body: string }[] }
export function rankReferences({ query, files }: ReferenceInput) {
  const score = matcher(query)
  const hits: { index: number; start: number; score: number; text: string }[] = []
  for (const [index, file] of files.entries()) {
    const chars = Array.from(file.body)
    for (let start = 0; start < chars.length; start += 360) {
      const text = chars.slice(start, start + 480).join('')
      const value = score(text, false, chars[start - 1], chars[start + 480])
      if (value > 0) hits.push({ index, start, score: value, text })
      if (start + 480 >= chars.length) break
    }
  }
  const best: typeof hits = []
  for (const hit of hits.sort((a, b) => b.score - a.score)) {
    if (best.some((h) => h.index === hit.index && Math.abs(h.start - hit.start) < 480)) continue
    best.push(hit)
    if (best.length === 3) break
  }
  return best.map((h) => ({ title: files[h.index]?.title, position: h.start + 1, text: h.text }))
}
