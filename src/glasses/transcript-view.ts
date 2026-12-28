import type { Speaker } from '../db'
import { captionText, ellipsize, lineWidth, tailLines, wrapLines } from './text'

/**
 * Transcript strip and captions-only text (SPEC §5.3 clear after quiet, §5.5). Pure.
 *
 * - New line per sentence and per segment (= per utterance / speaker change).
 * - Self speech starts with `> `; unknown is drawn like other.
 * - 自分の発言を隠す hides `self` from the lens only.
 * - Lines of finals never reflow (same text + width = same lines); the partial is drawn on its
 *   own lines after them, so a growing partial only changes its own (last) lines.
 * - Whole-line scroll: the last `maxLines` lines are shown.
 */

export interface CaptionSegment {
  readonly source?: 'tab' | undefined
  readonly onVisible?: () => void
  readonly translated?: boolean
  readonly text: string
  readonly speaker: Speaker
}

export interface CaptionSource {
  /** Finals of this session, oldest first. */
  readonly segments: readonly CaptionSegment[]
  /** Current partial (not yet final), or null. */
  readonly partial: CaptionSegment | null
}

/** Clear-after-quiet bookkeeping (display only; the transcript itself is never touched). */
export interface QuietState {
  /** Segments with index < hiddenCount were blanked by a quiet period and stay hidden. */
  readonly hiddenCount: number
  /** Time of the last partial or final (ms), or null before any speech. */
  readonly lastActivityAt: number | null
}

export const INITIAL_QUIET: QuietState = { hiddenCount: 0, lastActivityAt: null }

/** Call on every partial or final. */
export function noteActivity(q: QuietState, now: number): QuietState {
  return { ...q, lastActivityAt: now }
}

function quietElapsed(q: QuietState, now: number, quietSec: number): boolean {
  return quietSec > 0 && q.lastActivityAt !== null && now - q.lastActivityAt >= quietSec * 1000
}

/**
 * Call on a timer tick. Once `quietSec` passed with no activity, everything said so far is
 * hidden; the next partial starts on a fresh, empty view. `quietSec` 0 = オフ.
 */
export function applyQuiet(q: QuietState, now: number, quietSec: number, segmentCount: number): QuietState {
  if (!quietElapsed(q, now, quietSec) || q.hiddenCount === segmentCount) return q
  return { ...q, hiddenCount: segmentCount }
}

/** When the view blanks next (for scheduling a tick), or null. */
export function quietDeadline(q: QuietState, quietSec: number): number | null {
  if (quietSec <= 0 || q.lastActivityAt === null) return null
  return q.lastActivityAt + quietSec * 1000
}

const SENTENCE = /[^。．！？!?]*(?:[。．！？!?]+[」』）)"']*|$)/gu

/** Splits an utterance into sentences (Japanese and Latin terminators). */
export function splitSentences(text: string): string[] {
  const out: string[] = []
  for (const para of text.split('\n')) {
    // Latin '.' ends a sentence only when followed by a space (keeps 3.14).
    const parts = para.replace(/([.])\s+/g, '$1\n').split('\n')
    for (const p of parts) {
      for (const m of p.match(SENTENCE) ?? []) {
        const s = m.trim()
        if (s !== '') out.push(s)
      }
    }
  }
  return out
}

export interface CaptionOptions {
  /** Inner width in px of the strip / captions box. */
  readonly width: number
  readonly maxLines: number
  readonly hideOwnWords: boolean
  readonly clearAfterQuietSec: number
  readonly now: number
}

export const SELF_PREFIX = '> '

function segmentLines(seg: CaptionSegment, width: number): string[] {
  const text = captionText(seg.text).replace(/\n+/g, ' ').trim()
  if (text === '') return []
  if (seg.source === 'tab') {
    const mark = 'タブ '
    const room = width - Math.ceil(lineWidth(mark))
    if (room <= 0) return []
    return splitSentences(text).flatMap((s) => wrapLines(s, room).map((line) => mark + line))
  }
  const prefix = seg.speaker === 'self' ? SELF_PREFIX : ''
  return splitSentences(text).flatMap((s) => wrapLines(prefix + s, width))
}

/** Lines to draw (at most `maxLines`, newest at the bottom). */
export function captionLines(src: CaptionSource, q: QuietState, o: CaptionOptions): string[] {
  if (quietElapsed(q, o.now, o.clearAfterQuietSec)) return []
  const visible = (s: CaptionSegment): boolean => !(o.hideOwnWords && s.speaker === 'self')
  const tail: string[] = []
  if (src.partial && visible(src.partial)) tail.push(...segmentLines(src.partial, o.width))
  // Walk finals backwards until the view is full; earlier segments cannot affect these lines.
  const blocks: string[][] = []
  let count = tail.length
  for (let i = src.segments.length - 1; i >= q.hiddenCount && count < o.maxLines; i--) {
    const seg = src.segments[i] as CaptionSegment
    if (!visible(seg)) continue
    const lines = segmentLines(seg, o.width)
    if (lines.length) seg.onVisible?.()
    const remaining = o.maxLines - count
    if (seg.translated && lines.length > remaining) {
      lines.length = remaining
      lines[remaining - 1] = ellipsize(lines[remaining - 1] ?? '', o.width)
    }
    blocks.unshift(lines)
    count += lines.length
  }
  return tailLines([...blocks.flat(), ...tail], o.maxLines)
}
