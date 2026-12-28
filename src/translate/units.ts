/**
 * Translation units (SPEC §16.1). Pure state machine: STT finals → units to translate.
 * Partials never enter a unit. Time is passed in; the caller arms a timer for `deadline()`.
 */

export type Direction = 'ja-en' | 'x-ja'
export type LangClass = 'ja' | 'other'

export interface Unit {
  readonly tabSession?: number
  readonly id: number
  /** Capture start of the first contributing final, independent of the idle deadline. */
  readonly startMs?: number
  readonly text: string
  readonly lang: LangClass
  readonly direction: Direction
}

/** Weight caps per language class (CJK char = 1, other char = 0.5). */
export const UNIT_CAP: Readonly<Record<LangClass, number>> = { ja: 50, other: 90 }
/** Utterance end flushes a unit at least this heavy. */
export const MIN_UTTERANCE_WEIGHT = 8
/** Pending text with no new final for this long is flushed. */
export const IDLE_FLUSH_MS = 1500
/** A cut point must be at least this fraction of the cap into the text. */
const CUT_MIN_FRACTION = 0.6

const TERMINATORS = '。．！？!?.…'
const CLOSERS = '」』）)"\'”’'
const SENTENCE_END = new RegExp(`[${TERMINATORS}][${CLOSERS}]*$`)
/** A cut whose remainder is only terminators/closers keeps them on the head instead. */
const PUNCT_ONLY = new RegExp(`^[${TERMINATORS}${CLOSERS}\\s、，,]*$`)
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}　-〿＀-￯ー]/u
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u
const HAN = /\p{Script=Han}/u
const CUT_CHARS = new Set(Array.from('、，,;；:：　 '))

export function weight(text: string): number {
  let w = 0
  for (const ch of text) w += CJK.test(ch) ? 1 : 0.5
  return w
}

export function endsSentence(text: string): boolean {
  return SENTENCE_END.test(text.trimEnd())
}

/** Script heuristic when the STT gives no language (SPEC §16.1). */
export function scriptLang(text: string): LangClass {
  if (KANA.test(text)) return 'ja'
  if (HAN.test(text)) return 'ja'
  return 'other'
}

export function langClass(code: string | undefined, text: string): LangClass {
  if (code) return code.toLowerCase().startsWith('ja') ? 'ja' : 'other'
  return scriptLang(text)
}

export function directionOf(lang: LangClass): Direction {
  return lang === 'ja' ? 'ja-en' : 'x-ja'
}

/** Joins two pieces: a space only when neither side is CJK (like TranscriptStore). */
export function joinText(a: string, b: string): string {
  if (a === '') return b
  if (b === '') return a
  return CJK.test(a.slice(-1)) || CJK.test(Array.from(b)[0] ?? '') ? `${a}${b}` : `${a} ${b}`
}

/** Index after which to cut a text of weight ≥ cap: last boundary past CUT_MIN_FRACTION, else the cap. */
export function cutIndex(text: string, cap: number): number {
  const cps = Array.from(text)
  let w = 0
  let capAt = cps.length
  let boundary = -1
  for (let i = 0; i < cps.length; i++) {
    const ch = cps[i] as string
    w += CJK.test(ch) ? 1 : 0.5
    if (w >= cap * CUT_MIN_FRACTION && (CUT_CHARS.has(ch) || TERMINATORS.includes(ch))) boundary = i + 1
    if (w >= cap) {
      capAt = i + 1
      break
    }
  }
  const at = boundary > 0 ? boundary : capAt
  return cps.slice(0, at).join('').length
}

interface Pending {
  text: string
  votes: Record<LangClass, number>
  lastAt: number
  startMs: number
}

export class UnitBuilder {
  constructor(private readonly forceForeign = false) {}
  private pending: Pending | null = null
  private nextId = 1

  /** A late or paused final must neither extend nor flush eligible speech. */
  isolatedFinal(text: string, language: string | undefined, at: number, startMs = at): Unit[] {
    const pending = this.pending
    this.pending = null
    try {
      return [...this.final(text, language, at, startMs), ...this.flush()]
    } finally {
      this.pending = pending
    }
  }

  /** Feeds one final; returns units that became complete. */
  final(text: string, language: string | undefined, at: number, startMs = at): Unit[] {
    const t = text.trim()
    if (t === '') return []
    const out: Unit[] = []
    const lang = this.forceForeign ? 'other' : langClass(language, t)
    if (this.pending && this.currentLang() !== lang) out.push(...this.flush())
    const p = this.pending ?? { text: '', votes: { ja: 0, other: 0 }, lastAt: at, startMs }
    this.pending = p
    p.text = joinText(p.text, t)
    p.lastAt = at
    p.votes[lang] += weight(t)
    // Size cuts first (also for punctuated text), then a sentence end flushes the remaining tail.
    for (;;) {
      const cur = this.pending as Pending | null
      if (!cur) break
      const cap = UNIT_CAP[this.currentLang()]
      if (weight(cur.text) < cap) break
      const i = cutIndex(cur.text, cap)
      const head = cur.text.slice(0, i).trim()
      const rest = cur.text.slice(i).trim()
      if (head === '' || rest === cur.text || PUNCT_ONLY.test(rest)) {
        out.push(...this.flush())
        break
      }
      out.push(this.make(head, cur))
      cur.text = rest
      // Only advance the estimate once the remainder comes entirely from this final.
      if (rest.length <= t.length) cur.startMs = startMs
      if (rest === '') {
        this.pending = null
        break
      }
    }
    if (this.pending && endsSentence(this.pending.text)) out.push(...this.flush())
    return out
  }

  /** Utterance end: flush when the pending text is long enough (short ones wait for the idle flush). */
  utteranceEnd(): Unit[] {
    if (!this.pending) return []
    return weight(this.pending.text) >= MIN_UTTERANCE_WEIGHT ? this.flush() : []
  }

  /** Time at which `tick` would flush, or null. */
  deadline(): number | null {
    return this.pending ? this.pending.lastAt + IDLE_FLUSH_MS : null
  }

  tick(now: number): Unit[] {
    if (!this.pending || now < this.pending.lastAt + IDLE_FLUSH_MS) return []
    return this.flush()
  }

  /** Stop / forced end. */
  flush(): Unit[] {
    const p = this.pending
    this.pending = null
    if (!p || p.text.trim() === '') return []
    return [this.make(p.text.trim(), p)]
  }

  get pendingText(): string {
    return this.pending?.text ?? ''
  }

  reset(): void {
    this.pending = null
  }

  private currentLang(p: Pending | null = this.pending): LangClass {
    if (!p) return 'ja'
    if (p.votes.ja + p.votes.other === 0) return scriptLang(p.text)
    return p.votes.ja >= p.votes.other ? 'ja' : 'other'
  }

  private make(text: string, p: Pending): Unit {
    const lang = this.currentLang(p)
    return { id: this.nextId++, startMs: p.startMs, text, lang, direction: directionOf(lang) }
  }
}
