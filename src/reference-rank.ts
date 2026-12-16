import { matcher } from './history-terms'
export type ReferenceInput = { query: string; spaced?: string; files: { title: string; body: string }[] }
// Preserve all possible word breaks inside spoken product codes, without enumerating
// partitions of the whole question. Only whole alphanumeric runs may be joined.
function splitCodes(speech: string) {
  const codes = new Set<string>()
  const tokens = [
    ...speech
      .normalize('NFKC')
      .toLowerCase()
      .replace(/(\d)\s+(?=\d)/gu, '$1')
      .matchAll(/[a-z0-9]+|[^a-z0-9\s]+/gu),
  ]
  for (const i of tokens.keys()) {
    let code = ''
    for (const part of tokens.slice(i)) {
      if (!/^[a-z0-9]/.test(part[0])) break
      code += part[0]
      if (code.length > 64) break
      if (/[a-z]/.test(code) && /[0-9]/.test(code)) codes.add(code)
    }
  }
  return codes
}
export function rankReferences({ query, spaced, files }: ReferenceInput) {
  const score = matcher(query)
  const words = spaced && spaced !== query ? matcher(spaced) : undefined
  const codes = splitCodes(spaced ?? '')
  const hits: { index: number; start: number; score: number; relevance: number; text: string }[] = []
  for (const [index, file] of files.entries()) {
    const chars = Array.from(file.body)
    for (let start = 0; start < chars.length; start += 360) {
      const text = chars.slice(start, start + 480).join('')
      const left = chars[start - 1]
      const right = chars[start + 480]
      const relevance = Math.max(score(text, false, left, right), words?.(text, false, left, right) ?? 0)
      let value = relevance
      if (codes.size && value < 1) {
        const source = text.normalize('NFKC').toLowerCase()
        for (const match of source.matchAll(/[a-z0-9]+/gu)) {
          if (!codes.has(match[0])) continue
          if (match.index === 0 && /[a-z0-9]/i.test(left?.normalize('NFKC') ?? '')) continue
          if (match.index + match[0].length === source.length && /[a-z0-9]/i.test(right?.normalize('NFKC') ?? ''))
            continue
          value = Math.max(value, 0.96 + match[0].length / 2000)
        }
      }
      if (value > 0) hits.push({ index, start, score: value, relevance, text })
      if (start + 480 >= chars.length) break
    }
  }
  const best: typeof hits = []
  for (const hit of hits.sort((a, b) => b.score - a.score || b.relevance - a.relevance)) {
    if (best.some((h) => h.index === hit.index && Math.abs(h.start - hit.start) < 480)) continue
    best.push(hit)
    if (best.length === 3) break
  }
  return best.map((h) => ({ index: h.index, title: files[h.index]?.title, position: h.start + 1, text: h.text }))
}
