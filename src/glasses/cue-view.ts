import type { Width } from '../config'
import type { CueState } from '../db'
import type { CueType } from '../modes'
import { CUE_BODY_LINES, cueInnerWidth } from './layout'
import { bracketLabel, droppedText } from './strings'
import {
  captionText,
  chooseCueWidth,
  fitLine,
  fits,
  pageMarker,
  paginate,
  prepareCueText,
  prepareTrigger,
  wrapLines,
} from './text'

/**
 * Cue area model (SPEC §5.2, §5.3). Pure.
 *
 * - A new cue never replaces the one being read: up to 3 wait in a queue; when a 4th arrives the
 *   oldest waiting one is dropped and the next shown cue says how many were dropped.
 * - Width is chosen once per cue (chooseCueWidth) and fixed while shown; a streaming quick-action
 *   result is laid out at wide because its final length is unknown.
 * - Head-first pages of 3 body lines; CLICK = next page, CLICK on the last page = dismiss.
 * - A cue stays until dismissed or `holdSec` after its last page was shown (and its stream ended),
 *   then the next queued cue is shown.
 * - Only cue state `on` draws; quiet/paused/off cues never reach the lens.
 */

export const QUEUE_MAX = 3

export interface LensCue {
  readonly agent?: boolean
  readonly portrait?: import('../cues/portrait').PortraitRequest
  readonly id: string
  /** `action` = quick-action result (label shown as `［ラベル］`), `cue` = automatic cue. */
  readonly kind: 'cue' | 'action'
  /** Automatic cue type (icon); absent for quick actions and summaries. */
  readonly type?: CueType
  readonly label: string
  readonly text: string
  /** The words that triggered it (question / claim); may be empty. */
  readonly trigger: string
  /** True while a quick-action result is still streaming in. */
  readonly streaming: boolean
}

export interface ShownCue {
  readonly cue: LensCue
  readonly width: Width
  readonly pages: readonly (readonly string[])[]
  readonly page: number
  /** When the last page became visible with the stream complete; starts the hold timer. */
  readonly lastPageAt: number | null
  /** Older cues dropped from the queue while the previous cue was read. */
  readonly dropped: number
}

export interface CueViewState {
  readonly current: ShownCue | null
  readonly queue: readonly LensCue[]
  readonly dropped: number
  /** Geometry of the last shown cue, kept after dismissal so the page is not rebuilt. */
  readonly geometry: { readonly width: Width; readonly bodyLines: number }
}

export function initialCueView(selected: Width): CueViewState {
  return { current: null, queue: [], dropped: 0, geometry: { width: selected, bodyLines: CUE_BODY_LINES } }
}

/** Lens body text of a cue (quick actions carry their label first). */
export function cueBodyText(cue: LensCue): string {
  const text = prepareCueText(cue.text)
  return cue.agent ||
    cue.kind === 'action' ||
    cue.type === 'named' ||
    (cue.type === 'answer' && cue.label.includes('ウェブ未確認'))
    ? bracketLabel(captionText(cue.label).trim() || '操作') + text
    : text
}

function layoutCue(cue: LensCue, selected: Width): { width: Width; pages: string[][] } {
  const body = cueBodyText(cue)
  if (cue.streaming) {
    return { width: 'wide', pages: paginate(wrapLines(body, cueInnerWidth('wide')), CUE_BODY_LINES) }
  }
  const fit = chooseCueWidth(body, selected, !!cue.portrait)
  return { width: fit.width, pages: paginate(fit.lines, CUE_BODY_LINES) }
}

function onLastPage(c: ShownCue): boolean {
  return c.page >= c.pages.length - 1
}

function withHold(c: ShownCue, now: number): ShownCue {
  if (c.lastPageAt !== null || c.cue.streaming || !onLastPage(c)) return c
  return { ...c, lastPageAt: now }
}

function show(s: CueViewState, cue: LensCue, now: number, selected: Width, dropped: number): CueViewState {
  const { width, pages } = layoutCue(cue, selected)
  const shown = withHold({ cue, width, pages, page: 0, lastPageAt: null, dropped }, now)
  // A streaming result reserves all body lines so its growth never rebuilds the page.
  const bodyLines = cue.streaming ? CUE_BODY_LINES : Math.max(1, Math.min(CUE_BODY_LINES, pages[0]?.length ?? 1))
  return { ...s, current: shown, geometry: { width, bodyLines } }
}

/** A new cue for the lens. Ignored unless the cue state is `on`. */
export function pushCue(s: CueViewState, cue: LensCue, now: number, selected: Width, state: CueState): CueViewState {
  if (state !== 'on') return s
  if (s.current === null) return show(s, cue, now, selected, s.dropped)
  const queue = [...s.queue, cue]
  let dropped = s.dropped
  while (queue.length > QUEUE_MAX) {
    queue.shift()
    dropped++
  }
  return { ...s, queue, dropped }
}

/** Streaming update (or completion) of a cue already pushed; unknown ids are ignored. */
export function updateCue(
  s: CueViewState,
  id: string,
  text: string,
  streaming: boolean,
  now: number,
  source?: Pick<LensCue, 'label' | 'agent'>,
): CueViewState {
  const attribution = source?.agent ? { agent: true, label: source.label } : {}
  const c = s.current
  if (c?.cue.id === id) {
    const cue = { ...c.cue, ...attribution, text, streaming }
    // Width stays fixed while shown; only the pages change.
    const pages = paginate(wrapLines(cueBodyText(cue), cueInnerWidth(c.width)), CUE_BODY_LINES)
    const page = Math.min(c.page, pages.length - 1)
    const stillLast = page >= pages.length - 1 && c.page >= c.pages.length - 1
    const next = withHold({ ...c, cue, pages, page, lastPageAt: stillLast ? c.lastPageAt : null }, now)
    const bodyLines = Math.min(CUE_BODY_LINES, Math.max(s.geometry.bodyLines, pages[0]?.length ?? 1))
    return { ...s, current: next, geometry: { ...s.geometry, bodyLines } }
  }
  const i = s.queue.findIndex((c) => c.id === id)
  if (i < 0) return s
  const queue = s.queue.map((c, j) => (j === i ? { ...c, ...attribution, text, streaming } : c))
  return { ...s, queue }
}

/** Shows the next queued cue (or nothing). */
export function dismissCue(s: CueViewState, now: number, selected: Width): CueViewState {
  const [next, ...rest] = s.queue
  const base: CueViewState = { ...s, current: null, queue: rest }
  if (!next) return base
  return show({ ...base, dropped: 0 }, next, now, selected, s.dropped)
}

/** CLICK in the live session: next page, or dismiss on the last page. */
export function clickCue(s: CueViewState, now: number, selected: Width): CueViewState {
  const c = s.current
  if (!c) return s
  if (onLastPage(c)) return dismissCue(s, now, selected)
  return { ...s, current: withHold({ ...c, page: c.page + 1 }, now) }
}

/** When the hold timer of the shown cue ends, or null. */
export function cueDeadline(s: CueViewState, holdSec: number): number | null {
  const at = s.current?.lastPageAt
  return at === null || at === undefined ? null : at + holdSec * 1000
}

/** Timer tick: dismisses the shown cue once its hold time is over. */
export function tickCue(s: CueViewState, now: number, holdSec: number, selected: Width, visible = true): CueViewState {
  const d = cueDeadline(s, holdSec)
  // A photo may arrive behind a hint or become current when a different card expires.
  const hiddenPhoto = !visible && s.current?.cue.id.startsWith('photo:')
  const next = !hiddenPhoto && d !== null && now >= d ? dismissCue(s, now, selected) : s
  const current = next.current
  if (!current?.cue.id.startsWith('photo:')) return next
  const shown = visible
    ? withHold(current, now)
    : current.lastPageAt === null
      ? current
      : { ...current, lastPageAt: null }
  return shown === current ? next : { ...next, current: shown }
}

/** Cue state left `on` (quiet / paused / off): nothing more on the lens. */
export function clearCues(s: CueViewState): CueViewState {
  return { ...s, current: null, queue: [], dropped: 0 }
}

export interface CueRender {
  readonly body: string
  readonly trigger: string
  /** Icon to draw in front of the cue, null = no cue (aperture visible instead). */
  readonly icon: CueType | 'action' | 'agent' | null
  readonly width: Width
  readonly bodyLines: number
  readonly lastPage: boolean
}

/**
 * Trigger line: page marker and dropped count are never cut; the trigger words get the rest,
 * in 「」, cut with `…`.
 */
export function composeTriggerLine(marker: string, dropped: number, trigger: string, width: number): string {
  const fixed = [marker, dropped > 0 ? droppedText(dropped) : ''].filter((x) => x !== '').join(' ')
  const words = prepareTrigger(trigger)
  if (words === '') return fixed
  const prefix = fixed === '' ? '' : `${fixed} `
  const quoted = `${prefix}「${words}」`
  if (fits(quoted, width)) return quoted
  const cut = fitLine(`${prefix}「${words}`, width)
  return cut.length > prefix.length + 1 ? cut : fixed
}

export function renderCue(s: CueViewState, showTrigger = true): CueRender {
  const c = s.current
  if (!c) {
    return {
      body: '',
      trigger: '',
      icon: null,
      width: s.geometry.width,
      bodyLines: s.geometry.bodyLines,
      lastPage: true,
    }
  }
  const lines = c.pages[c.page] ?? []
  const marker = c.pages.length > 1 ? pageMarker(c.page, c.pages.length) : ''
  return {
    body: lines.join('\n'),
    trigger: composeTriggerLine(
      marker,
      c.dropped,
      showTrigger ? c.cue.trigger : '',
      cueInnerWidth(c.width, !!c.cue.portrait),
    ),
    icon: c.cue.agent ? 'agent' : c.cue.kind === 'action' ? 'action' : (c.cue.type ?? 'answer'),
    width: c.width,
    bodyLines: s.geometry.bodyLines,
    lastPage: onLastPage(c),
  }
}
