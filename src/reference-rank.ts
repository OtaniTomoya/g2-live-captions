import { matcher } from './history-terms'
export type ReferenceInput = { query: string; spaced?: string; files: { title: string; body: string }[] }
export function rankReferences({ query, spaced, files }: ReferenceInput) {
  const score = matcher(query)
  const words = spaced && spaced !== query ? matcher(spaced) : undefined
  const hits: { index: number; start: number; score: number; text: string }[] = []
  for (const [index, file] of files.entries()) {
    const chars = Array.from(file.body)
    for (let start = 0; start < chars.length; start += 360) {
      const text = chars.slice(start, start + 480).join('')
      const left = chars[start - 1]
      const right = chars[start + 480]
      const value = Math.max(score(text, false, left, right), words?.(text, false, left, right) ?? 0)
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
