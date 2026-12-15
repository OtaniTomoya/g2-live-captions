import type { Frame } from '../glasses/frame'
import { roleInnerWidth, TR_LINES, translateLayout, translateStartLayout } from '../glasses/layout'
import { LENS_TEXT } from '../glasses/strings'
import { composeStatus, ELLIPSIS, fitLine, fits, prepareCueText, tailLines, wrapLines } from '../glasses/text'
import { PAIR_NOTE, type Pair } from './engine'
import { joinText } from './units'

/** Lens frames for translation mode (SPEC §16.2). Pure. */

export const MODE_LABEL = '翻訳'
const SOURCE_NOTES = new Set<string>([
  PAIR_NOTE.auth,
  PAIR_NOTE.rateLimit,
  PAIR_NOTE.quota,
  PAIR_NOTE.changed,
  PAIR_NOTE.cap,
  PAIR_NOTE.usage,
])
const sourceOnly = (p: Pair) => p.state === 'failed' && SOURCE_NOTES.has(p.note)

export interface TranslateLensView {
  /** closeError: the run ended but its mic close never confirmed (SPEC §17.4). */
  readonly screen: 'start' | 'running' | 'closeError'
  readonly pairs: readonly Pair[]
  /** Finals not yet in a unit (UnitBuilder pending text). */
  readonly pendingSource: string
  /** Live STT partial. */
  readonly partial: string
  /** pickStatus() text, or null. */
  readonly status: string | null
}

/** Text shown for a pair's translation slot. */
export function pairText(p: Pair): string {
  if (p.state === 'failed') return p.note
  if (p.translation === '') return p.state === 'queued' || p.state === 'streaming' ? LENS_TEXT.translateWaiting : ''
  return p.translation
}

/** One line holding the END of `text`; cut from the front with a leading `…`. */
export function fitTail(text: string, width: number): string {
  const one = text.replace(/\s*\n+\s*/g, ' ').trim()
  if (fits(one, width)) return one
  const cps = Array.from(one)
  let lo = 0
  let hi = cps.length
  // Smallest start index whose suffix fits after the ellipsis.
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (fits(ELLIPSIS + cps.slice(mid).join('').trimStart(), width)) hi = mid
    else lo = mid + 1
  }
  const out = ELLIPSIS + cps.slice(lo).join('').trimStart()
  return fits(out, width) ? out : ''
}

/** Index of the pair shown big: newest with text or failed; else the newest. */
export function shownIndex(pairs: readonly Pair[]): number {
  for (let i = pairs.length - 1; i >= 0; i--) {
    const p = pairs[i] as Pair
    if (p.translation !== '' || p.state === 'failed') return i
  }
  return pairs.length - 1
}

export function composeTranslateFrame(v: TranslateLensView): Frame {
  if (v.screen !== 'running') {
    const layout = translateStartLayout()
    const w = roleInnerWidth(layout, 'main')
    const main = (
      v.screen === 'closeError'
        ? [LENS_TEXT.translateTitle, LENS_TEXT.translateCloseError, LENS_TEXT.translateCloseRetry]
        : [LENS_TEXT.translateTitle, LENS_TEXT.translateDesc, LENS_TEXT.translateStartHint, LENS_TEXT.translateRunHint]
    )
      .map((l) => fitLine(l, w))
      .join('\n')
    return {
      layout,
      text: { main, status: composeStatus(v.status, '', roleInnerWidth(layout, 'status')) },
      images: {},
    }
  }
  const layout = translateLayout()
  const width = roleInnerWidth(layout, 'trText')
  const pairs = v.pairs.filter((p) => p.state !== 'cancelled' || p.translation !== '')
  const i = shownIndex(pairs)
  const shown = i >= 0 ? pairs[i] : undefined
  const older = i > 0 ? pairs.slice(0, i) : []
  const newer = i >= 0 ? pairs.slice(i + 1) : pairs
  const historyLines = older
    .slice(-6)
    .flatMap((p) =>
      sourceOnly(p)
        ? [fitLine(`原文　${prepareCueText(p.source).replaceAll('\n', ' ')}`, width)]
        : wrapLines(prepareCueText(pairText(p)), width),
    )
    .filter((l) => l !== '')
  const raw = shown && sourceOnly(shown)
  const textLines = shown ? wrapLines(prepareCueText(raw ? shown.source : pairText(shown)), width) : []
  let live = ''
  for (const p of newer) live = joinText(live, p.source)
  live = joinText(live, v.pendingSource.trim())
  live = joinText(live, v.partial.trim())
  return {
    layout,
    text: {
      trHistory: tailLines(historyLines, TR_LINES.history).join('\n'),
      trSource: shown ? fitLine(prepareCueText(raw ? shown.note : shown.source), width) : '',
      trText: tailLines(textLines, TR_LINES.text).join('\n'),
      trPartial: fitTail(prepareCueText(live), width),
      status: composeStatus(v.status, MODE_LABEL, roleInnerWidth(layout, 'status')),
    },
    images: {},
  }
}
