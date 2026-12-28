import { SAMPLE_RATE } from '../audio/input'
import type { Speaker } from '../db'

/** Speaker/time timeline kept for this much audio per connection. */
const TIMELINE_KEEP_S = 300

const CJK = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\u3000-\\u303F\\uFF00-\\uFFEF\\u30FC'
const CJK_GAP = new RegExp(`(?<=[${CJK}])\\s+(?=[${CJK}])`, 'gu')
const IS_CJK = new RegExp(`[${CJK}]`, 'u')

/** Trims and removes spaces Deepgram may put between Japanese tokens; keeps spaces in Latin text. */
export function normalizeText(s: string): string {
  return s.replace(CJK_GAP, '').replace(/\s+/g, ' ').trim()
}

export function joinWords(words: readonly string[]): string {
  let out = ''
  for (const w of words) {
    if (out === '') out = w
    else out += IS_CJK.test(out.slice(-1)) && IS_CJK.test(w.slice(0, 1)) ? w : ` ${w}`
  }
  return normalizeText(out)
}

interface Run {
  readonly t0: number
  t1: number
  readonly speaker: Speaker
  readonly wall0: number
  readonly epoch: number
  readonly searchEpoch: number
}

/** Maps stream time (s since the connection's first sample) → speaker and wall time. */
export class AudioTimeline {
  private runs: Run[] = []
  private sampleCount = 0
  private sampleTimed = false

  add(samples: number, speaker: Speaker, at: number, epoch = 0, searchEpoch = 0, sampleTimed = false): void {
    this.sampleTimed = sampleTimed
    const dur = samples / SAMPLE_RATE
    const t0 = this.sampleCount / SAMPLE_RATE
    this.sampleCount += samples
    const t1 = this.sampleCount / SAMPLE_RATE
    const wall0 = at - dur * 1000
    const last = this.runs[this.runs.length - 1]
    const expectedWall = last ? last.wall0 + (t0 - last.t0) * 1000 : 0
    if (
      last &&
      last.searchEpoch === searchEpoch &&
      last.epoch === epoch &&
      last.speaker === speaker &&
      Math.abs(expectedWall - wall0) < (sampleTimed ? 1 : 250)
    )
      last.t1 = t1
    else this.runs.push({ t0, t1, speaker, wall0, epoch, searchEpoch })
    const keepFrom = t1 - TIMELINE_KEEP_S
    while (this.runs.length > 1 && (this.runs[0]?.t1 ?? 0) < keepFrom) this.runs.shift()
  }

  speakerOver(t0: number, t1: number): Speaker {
    const acc: Record<Speaker, number> = { self: 0, other: 0, unknown: 0 }
    let any = false
    for (const r of this.runs) {
      const o = Math.min(t1, r.t1) - Math.max(t0, r.t0)
      if (o > 0) {
        acc[r.speaker] += o
        any = true
      }
    }
    if (!any) return this.at(t0)?.speaker ?? 'unknown'
    const order: Speaker[] = ['other', 'self', 'unknown']
    return order.reduce((best, s) => (acc[s] > acc[best] ? s : best), order[0] as Speaker)
  }

  searchEpoch(t: number) {
    const run = this.at(t)
    return run && run.t0 <= t && t < run.t1 ? run.searchEpoch : -1
  }

  translationEpoch(t: number): number {
    const run = this.at(t)
    return run && run.t0 <= t && t < run.t1 ? run.epoch : -1
  }

  wallAt(t: number, fallback: number): number {
    const r = this.at(t)
    return r ? Math.round(r.wall0 + (t - r.t0) * 1000) : fallback
  }

  wallEnd(t: number, fallback: number, start = 0): number {
    // Select the last included sample, but return the exclusive end.
    if (!this.sampleTimed || t <= start) return this.wallAt(t, fallback)
    const r = this.at(t - 0.5 / SAMPLE_RATE)
    return r ? Math.round(r.wall0 + (t - r.t0) * 1000) : fallback
  }

  private at(t: number): Run | undefined {
    let best: Run | undefined
    for (const r of this.runs) {
      if (r.t0 <= t) best = r
      else break
    }
    return best ?? this.runs[0]
  }

  reset(): void {
    this.runs = []
    this.sampleCount = 0
    this.sampleTimed = false
  }
}

/** Lower-case base language of a BCP-47 tag ('ja-JP' → 'ja'), or null. */
export function baseLanguage(tag: unknown): string | null {
  if (typeof tag !== 'string') return null
  const base = tag.trim().toLowerCase().split(/[-_]/)[0] ?? ''
  return /^[a-z]{2,3}$/.test(base) ? base : null
}
