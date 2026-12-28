import type { Speaker, VoiceProfile } from '../db'
import { similarity } from './voice-samples'

type Interval = { startMs: number; endMs: number; speaker: Speaker }
export type VoiceWindow = Interval & { vector: Float32Array; sequence?: number }
export type ReferenceVoice = Pick<VoiceProfile, 'name' | 'self' | 'vector' | 'expiresAt'>
export type VoiceLabel = string | { temporary: string }
type Observation = VoiceWindow & { scores: number[] }

// Keep at most two minutes of voiced windows. Compare all profiles before checking
// the SDK role so that the role cannot turn an ambiguous score into a match.
export class VoiceEvidence {
  private windows: Observation[] = []
  constructor(private readonly profiles: readonly ReferenceVoice[]) {}

  recent(): readonly VoiceWindow[] {
    return this.windows
  }
  clear() {
    this.windows = []
  }

  add(window: VoiceWindow) {
    const { vector, startMs, endMs } = window
    const last = this.windows.at(-1)
    if (
      !Number.isFinite(startMs) ||
      !Number.isFinite(endMs) ||
      endMs - startMs < 3000 ||
      endMs - startMs > 4500 ||
      (last && startMs < last.endMs) ||
      vector.length !== 256 ||
      !vector.every(Number.isFinite) ||
      Math.abs(Math.hypot(...vector) - 1) > 0.001
    ) {
      this.clear()
      return
    }
    this.windows.push({ ...window, scores: this.profiles.map((p) => similarity(vector, p.vector)) })
    if (this.windows.length > 40) this.windows.shift()
  }

  estimate(line: Interval): VoiceLabel | undefined {
    if (!(line.startMs < line.endMs)) return
    const first = this.windows.findIndex((w) => w.startMs <= line.startMs && w.endMs > line.startMs)
    if (first < 0) return
    const anchor = this.windows[first]!
    if (line.speaker !== 'unknown' && line.speaker !== anchor.speaker) return
    const adjacent = (i: number) => {
      const a = this.windows[i],
        b = this.windows[i + 1]
      return (
        a &&
        b &&
        a.speaker === b.speaker &&
        a.sequence === b.sequence &&
        b.startMs === a.endMs &&
        similarity(a.vector, b.vector) >= 0.45
      )
    }
    let left = first,
      right = first
    while (left > 0 && first - left < 3 && adjacent(left - 1)) left--
    while (right - first < 5 && adjacent(right)) right++
    if (right === left || this.windows[right]!.endMs < line.endMs) return
    const group = this.windows.slice(left, right + 1)
    let winner = -1,
      best = 0,
      second = 0
    for (let i = 0; i < this.profiles.length; i++) {
      const score = group.reduce((sum, w) => sum + w.scores[i]!, 0) / group.length
      if (score > best) {
        second = best
        best = score
        winner = i
      } else second = Math.max(second, score)
    }
    const p = this.profiles[winner]
    if (
      !p ||
      best < 0.55 ||
      best - second < 0.12 ||
      (anchor.speaker !== 'unknown' && p.self !== (anchor.speaker === 'self'))
    )
      return
    for (const w of group) {
      const score = w.scores[winner]!
      if (score < 0.4 || w.scores.some((s, i) => i !== winner && score - s < 0.08)) return
    }
    return p.expiresAt === undefined ? p.name : { temporary: p.name }
  }
}
