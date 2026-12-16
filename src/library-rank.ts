import { matcher } from './history-terms'

export type Passage = { ordinal: number; position: number; text: string; revision: boolean }
export function libraryRank(question: string) {
  const score = matcher(question)
  const docs: { weight: number; ordinal: number; list: Passage[] }[] = []
  let omitted = false
  function scan(ordinal: number, title: string, body: string) {
    const chars = Array.from(body)
    let lastBest = 0
    const windows: { start: number; rank: number }[] = []
    for (let start = 0; start < chars.length; start += 360) {
      const rank = score(chars.slice(start, start + 480).join(''), false, chars[start - 1], chars[start + 480])
      if (rank > 0) {
        if (rank >= (windows[0]?.rank ?? 0)) lastBest = start
        if (windows.length === 24) omitted = true
        if (windows.length < 24 || rank > windows[23]!.rank) {
          windows.push({ start, rank })
          windows.sort((a, b) => b.rank - a.rank || a.start - b.start)
          if (windows.length > 24) windows.pop()
        }
      }
      if (start + 480 >= chars.length) break
    }
    if (!windows[0]) return
    const weight = windows[0].rank + score(title)
    if (docs.length >= 24 && weight < docs[23]!.weight) {
      omitted = true
      return
    }
    const list: Passage[] = []
    const spans: { position: number; end: number }[] = []
    function add(from: number, to: number, revision: boolean) {
      const raw = chars.slice(from, to).join('')
      const text = raw.trim()
      if (!text) return
      const position = from + 1 + Array.from(raw.slice(0, raw.length - raw.trimStart().length)).length
      const end = position + Array.from(text).length
      if (spans.some((p) => p.position <= position && p.end >= end)) return
      spans.push({ position, end })
      list.push({ ordinal, position, text, revision })
    }
    const include = (start: number) => add(Math.max(0, start - 120), start + 600, false)
    include(windows[0].start)
    let cursor = 0,
      offset = 0,
      corrections: number[] = []
    for (const match of body.matchAll(
      /訂正|変更|撤回|取消|延期|差し替え|更新|改訂|修正|正誤|\b(?:revised|correction|amended|cancelled)\b/giu,
    )) {
      offset += Array.from(body.slice(cursor, match.index)).length
      cursor = match.index
      if (offset - (corrections.at(-1) ?? -Infinity) < 100) continue
      if (corrections.length === 16) {
        corrections.shift()
        omitted = true
      }
      corrections.push(offset)
    }
    for (const at of corrections.reverse()) {
      if (list.length >= 16) {
        omitted = true
        break
      }
      add(Math.max(0, at - 100), at + 180, true)
    }
    if (lastBest !== windows[0].start) include(lastBest)
    for (const window of windows.slice(1)) {
      if (list.length >= 24) {
        omitted = true
        break
      }
      include(window.start)
    }
    docs.push({ weight, ordinal, list })
    docs.sort((a, b) => b.weight - a.weight || a.ordinal - b.ordinal)
    if (docs.length > 24) {
      docs.pop()
      omitted = true
    }
  }
  function result() {
    const passages: Passage[] = []
    for (let i = 0; i < 24; i++) {
      for (const doc of docs) {
        const entry = doc.list[i]
        if (!entry) continue
        if (passages.length >= 48) return { passages, omitted: true }
        passages.push(entry)
      }
    }
    return { passages, omitted }
  }
  return { scan, result }
}
