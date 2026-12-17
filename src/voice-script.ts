import { presentationText, romanize, sanitizeGlyphs, wrapLines, ZERO_WIDTH_DROP } from './glasses/text'

export function normalizedSpeech(s: string) {
  return Array.from(
    s
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}]/gu, ''),
  )
}
export interface VoiceScript {
  rows: string[]
  starts: number[]
  text: string
}

export function indexScript(source: string): VoiceScript {
  const raw = source.normalize('NFC').replace(ZERO_WIDTH_DROP, '').replace(/\r\n?/g, '\n').trim()
  const display = sanitizeGlyphs(raw)
  const latin = romanize(raw)
  if (presentationText(latin) !== latin) throw new Error()
  const rows = wrapLines(display.replace(/\n\s*\n/g, '\n'), 525)
  // Each output letter points back to the start of its source character.
  const offsets: number[] = []
  const text: string[] = []
  const input = Array.from(raw.replace(/\s/gu, ''))
  for (const [i, ch] of input.entries()) {
    for (const letter of sanitizeGlyphs(ch)) if (!/\s/u.test(letter)) offsets.push(i)
  }
  let offset = 0
  let previous = 0
  const starts = rows.map((row) => {
    const at = text.length
    offset += Array.from(row.replace(/\s/gu, '')).length
    const end = offsets[offset] ?? input.length
    text.push(...normalizedSpeech(input.slice(previous, end).join('')))
    previous = end
    return at
  })
  if (offset !== offsets.length || !text.length || !offset) throw new Error()
  return { rows, starts, text: text.join('') }
}

export class ReadingPosition {
  private chars: string[]
  private recent: string[] = []
  private speaker = ''
  private last = -Infinity
  private position = 0
  private anchored = false
  line = 0
  constructor(readonly script: VoiceScript) {
    this.chars = Array.from(script.text)
  }
  interrupt() {
    this.recent = []
    this.speaker = ''
    this.last = -Infinity
  }
  select(line: number) {
    if (!Number.isInteger(line) || line < 0 || line >= this.script.rows.length) return
    this.interrupt()
    this.line = line
    this.position = this.script.starts[line]!
    this.anchored = true
  }
  hear(text: string, speaker: string, at: number, start = at) {
    if (at < this.last) return
    if (speaker !== this.speaker || start - this.last > 2200) this.interrupt()
    this.speaker = speaker
    this.last = at
    if (speaker === 'other') return
    const phrase = normalizedSpeech(text)
    if (!phrase.length) return
    const joined = this.recent.concat(phrase)
    this.recent = joined.slice(-48)
    const end = (phrase.length > 48 ? this.matchFinal(phrase) : undefined) ?? this.match(Math.min(phrase.length, 48))
    if (end <= this.position) return
    this.position = end
    this.anchored = false
    while (this.line + 1 < this.script.starts.length && this.script.starts[this.line + 1]! <= end) this.line++
  }
  // Check a long final as a whole. Its own prefix is read speech, not a forward skip.
  // Only a missing match may fall back to the rolling suffix.
  private matchFinal(phrase: string[]) {
    const pos = this.position
    const start = Math.max(0, pos - 112)
    const pattern = phrase.join('')
    if (this.anchored && this.chars.slice(pos, pos + phrase.length).join('') === pattern) return pos + phrase.length
    const search = this.chars.slice(start, pos + 304 + phrase.length).join('')
    const at = search.indexOf(pattern)
    if (at < 0) return undefined
    if (search.indexOf(pattern, at + 1) !== -1) return pos
    const begin = start + Array.from(search.slice(0, at)).length
    return begin - pos > 96 ? pos : begin + phrase.length
  }
  private match(length: number) {
    const pos = this.position
    const tail = this.recent
    const start = Math.max(0, pos - 112)
    const search = this.chars.slice(start, pos + 304).join('')
    if (this.anchored && tail.length >= 8 && this.chars.slice(pos, pos + tail.length).join('') === tail.join(''))
      return pos + tail.length
    for (let n = tail.length; n >= 8; n--) {
      const pattern = tail.slice(-n).join('')
      const at = search.indexOf(pattern)
      if (at < 0) continue
      if (search.indexOf(pattern, at + 1) !== -1) return pos
      const begin = start + Array.from(search.slice(0, at)).length
      if (begin - pos > Math.min(96, 2 * n) || (begin > pos + 8 && 2 * n < length)) return pos
      if (begin > pos && n < tail.length) {
        const shorter = tail.slice(-n + 1).join('')
        if (search.indexOf(shorter) !== search.lastIndexOf(shorter)) return pos
      }
      return begin + n
    }
    return pos
  }
}
