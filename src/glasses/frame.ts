import type { Settings } from '../config'
import type { MinuteKind } from '../db'
import { isCaptionsOnly, type Mode, TRANSLATE_ID } from '../modes'
import { type ApertureState, agentBitmap, apertureBitmap, type Bitmap, emptyBitmap, iconBitmap } from './aperture'
import { type CueViewState, renderCue } from './cue-view'
import {
  APERTURE_SIZE,
  CAPTION_LINES,
  captionsLayout,
  endConfirmLayout,
  hintLayout,
  ICON_SIZE,
  type ImageRole,
  menuLayout,
  PAGE_LINES,
  type PageLayout,
  pagedLayout,
  pausedLayout,
  roleInnerWidth,
  SCREEN,
  STRIP_LINES,
  sessionLayout,
  startLayout,
  TEXT_PAD,
  type TextContents,
} from './layout'
import { type ActionItem, actionMenuLabels, type LensMenuItem, type LensState, lensMenuLabels } from './screen'
import { bracketLabel, LENS_TEXT } from './strings'
import {
  captionText,
  composeStatus,
  fitLine,
  headLines,
  pageMarker,
  paginate,
  prepareCueText,
  prepareTrigger,
  sanitizeGlyphs,
  wrapLines,
} from './text'
import { type CaptionSource, captionLines, type QuietState } from './transcript-view'

/** Composes what the lens should show for the current state (pure). The renderer diffs it. */

export interface Frame {
  /** Retract a transient page before transport recovery (§126). */
  readonly onPageFailure?: () => void
  /** The footer distinguishes selectable rows whose clipped titles can be identical. */
  readonly positionRequired?: boolean
  readonly layout: PageLayout
  readonly text: TextContents
  readonly images: Readonly<Partial<Record<ImageRole, Bitmap>>>
}

export interface HistoryItem {
  readonly label: string
  readonly text: string
  readonly trigger: string
}

/** Minutes item (SPEC §18.5); answer '' = 未回答 for qa. */
export interface LensMinute {
  readonly kind: MinuteKind
  readonly text: string
  readonly answer: string
}

export type EndWarning = 'blocked' | 'limited' | null

export interface LensView {
  readonly portrait?: Bitmap
  readonly lens: LensState
  /** Same order as LensContext.modes. */
  readonly modes: readonly (Pick<Mode, 'id' | 'name' | 'category' | 'namedLookup'> & Partial<Pick<Mode, 'noSave'>>)[]
  /** Mode of the running session (status line). */
  readonly activeModeName: string
  /** pickStatus() text, or null. */
  readonly status: string | null
  /** End warnings are independent of the status row (§18.2–3). */
  readonly endWarning?: EndWarning
  readonly searchEnabled?: boolean
  readonly routeNotice?: ((id: string) => string) | undefined
  readonly memoryEnabled?: boolean
  readonly portraitEnabled?: boolean
  readonly display: Settings['display']
  readonly cue: CueViewState
  readonly transcript: CaptionSource
  readonly quiet: QuietState
  readonly now: number
  readonly aperture: ApertureState
  readonly apertureFrame: number
  /** Newest first. */
  readonly history: readonly HistoryItem[]
  /** Newest first. */
  readonly minutes: readonly LensMinute[]
  readonly prepNote: string
  readonly actions: readonly ActionItem[]
  readonly lensMenu: readonly LensMenuItem[]
}

const PAGED_INNER = SCREEN.width - 2 * TEXT_PAD

/** Prep note view pages (SPEC §5.1, I-042): same text pipeline as a long cue. */
export function prepNotePages(note: string): string[][] {
  const lines = wrapLines(prepareCueText(note), PAGED_INNER)
  return lines.length === 0 ? [] : paginate(lines, PAGE_LINES)
}

/** One history entry: `［ラベル］text`, head-first, trigger words on the last line. */
export function historyText(item: HistoryItem, width: number = PAGED_INNER): string {
  const body = wrapLines(bracketLabel(captionText(item.label).trim() || '操作') + prepareCueText(item.text), width)
  const trig = prepareTrigger(item.trigger)
  if (trig === '') return headLines(body, PAGE_LINES, width).join('\n')
  return [...headLines(body, PAGE_LINES - 1, width), fitLine(`「${trig}」`, width)].join('\n')
}

/** One minutes item: `［話題］…` / `［質問］…` + `［答え］…|未回答` / `［決定］…`, head-first. */
export function minuteText(item: LensMinute, width: number = PAGED_INNER): string {
  const line = (label: string, t: string) => wrapLines(bracketLabel(label) + prepareCueText(t), width)
  if (item.kind !== 'qa') {
    const label = item.kind === 'topic' ? LENS_TEXT.minutesTopic : LENS_TEXT.minutesTodo
    return headLines(line(label, item.text), PAGE_LINES, width).join('\n')
  }
  const a = line(LENS_TEXT.minutesAnswer, item.answer || LENS_TEXT.minutesUnanswered)
  const aKept = Math.min(a.length, Math.ceil(PAGE_LINES / 2))
  const q = headLines(line(LENS_TEXT.minutesQuestion, item.text), PAGE_LINES - aKept, width)
  return [...q, ...headLines(a, PAGE_LINES - q.length, width)].join('\n')
}

function statusFor(layout: PageLayout, v: LensView, withMode: boolean): string {
  return composeStatus(v.status, withMode ? v.activeModeName : '', roleInnerWidth(layout, 'status'))
}

/** Fixed entries and automatic search warnings can use the second line of Start (SPEC §5.1, §17.2). */
function modeLines(v: LensView, width: number): string {
  const n = v.modes.length
  const m = n > 0 ? v.modes[((v.lens.modeIndex % n) + n) % n] : undefined
  if (!m) return '\n'
  if (m.id === TRANSLATE_ID)
    return `${fitLine(LENS_TEXT.translateTitle, width)}\n${fitLine(LENS_TEXT.translateDesc, width)}`
  const name = sanitizeGlyphs(m.name)
  const cat = sanitizeGlyphs(m.category).trim()
  const notice = v.routeNotice?.(m.id)
  const title = notice ? notice + '　' + name : cat === '' ? name : `${cat}${LENS_TEXT.categorySeparator}${name}`
  const detail = isCaptionsOnly(m)
    ? LENS_TEXT.captionsOnlyDetail
    : v.searchEnabled && m.namedLookup && v.display.showSupport
      ? v.portraitEnabled
        ? LENS_TEXT.namedPhoto
        : LENS_TEXT.namedSearch
      : ''
  const warning =
    v.memoryEnabled && !m.noSave && !isCaptionsOnly(m)
      ? [LENS_TEXT.autoMemory, detail].filter(Boolean).join('　')
      : detail
  return `${fitLine(title, width)}\n${fitLine(warning, width)}`
}

export function composeFrame(v: LensView): Frame {
  const s = v.lens.screen
  const d = v.display
  switch (s.kind) {
    case 'start': {
      const layout = startLayout()
      const w = roleInnerWidth(layout, 'main')
      return {
        layout,
        text: { main: `${modeLines(v, w)}\n${LENS_TEXT.startHint}`, status: statusFor(layout, v, false) },
        images: {},
      }
    }
    case 'hint': {
      const layout = hintLayout()
      return { layout, text: { main: LENS_TEXT.hintCard, status: statusFor(layout, v, true) }, images: {} }
    }
    case 'session': {
      const r = renderCue(v.cue, d.transcriptStrip)
      const layout = sessionLayout({
        cueWidth: r.width,
        ...(v.portrait && v.cue.current?.cue.portrait ? { portraitId: v.cue.current.cue.id } : {}),
        bodyLines: r.bodyLines,
        statusWidth: d.cueWidth,
        strip: d.transcriptStrip,
        captionWidth: d.captionWidth,
      })
      const text: Record<string, string> = {
        cue: r.body,
        trigger: r.trigger,
        status: statusFor(layout, v, true),
      }
      if (d.transcriptStrip) {
        text.strip = captionLines(v.transcript, v.quiet, {
          width: roleInnerWidth(layout, 'strip'),
          maxLines: STRIP_LINES,
          hideOwnWords: d.hideOwnWords,
          clearAfterQuietSec: d.clearAfterQuietSec,
          now: v.now,
        }).join('\n')
      }
      // The cue icon replaces the aperture while a cue is on the lens (I-004).
      return {
        layout,
        text,
        images: {
          ...(v.portrait ? { portrait: v.portrait } : {}),
          icon:
            r.icon === null ? emptyBitmap(ICON_SIZE, ICON_SIZE) : r.icon === 'agent' ? agentBitmap : iconBitmap(r.icon),
          aperture:
            r.icon === null ? apertureBitmap(v.aperture, v.apertureFrame) : emptyBitmap(APERTURE_SIZE, APERTURE_SIZE),
        },
      }
    }
    case 'captions': {
      const layout = captionsLayout(d.captionWidth)
      const lines = captionLines(v.transcript, v.quiet, {
        width: roleInnerWidth(layout, 'captions'),
        maxLines: CAPTION_LINES,
        hideOwnWords: d.hideOwnWords,
        clearAfterQuietSec: d.clearAfterQuietSec,
        now: v.now,
      })
      return {
        layout,
        text: { captions: lines.join('\n'), status: statusFor(layout, v, true) },
        images: { aperture: apertureBitmap(v.aperture, v.apertureFrame) },
      }
    }
    case 'menu': {
      const layout = menuLayout(actionMenuLabels(v.actions))
      return { layout, text: { status: statusFor(layout, v, true) }, images: {} }
    }
    case 'lensMenu': {
      const layout = menuLayout(lensMenuLabels(v.lensMenu), 'lensMenu')
      return { layout, text: { status: statusFor(layout, v, true) }, images: {} }
    }
    case 'history': {
      const layout = pagedLayout('history')
      const n = v.history.length
      const i = Math.max(0, Math.min(n - 1, s.index))
      const item = v.history[i]
      return {
        layout,
        text: {
          main: item ? historyText(d.transcriptStrip ? item : { ...item, trigger: '' }) : LENS_TEXT.historyEmpty,
          footer: n === 0 ? `${LENS_TEXT.prepLast}` : `${pageMarker(i, n)}　${LENS_TEXT.historyHint}`,
          status: statusFor(layout, v, true),
        },
        images: {},
      }
    }
    case 'minutes': {
      const layout = pagedLayout('minutes')
      const n = v.minutes.length
      const i = Math.max(0, Math.min(n - 1, s.index))
      const item = v.minutes[i]
      return {
        layout,
        text: {
          main: item ? minuteText(item) : LENS_TEXT.minutesEmpty,
          footer: n === 0 ? LENS_TEXT.prepLast : `${pageMarker(i, n)}　${LENS_TEXT.minutesHint}`,
          status: statusFor(layout, v, true),
        },
        images: {},
      }
    }
    case 'prepNote': {
      const layout = pagedLayout('prepNote')
      const pages = prepNotePages(v.prepNote)
      const p = Math.max(0, Math.min(pages.length - 1, s.page))
      const last = p >= pages.length - 1
      return {
        layout,
        text: {
          main: (pages[p] ?? []).join('\n'),
          footer: `${pageMarker(p, Math.max(1, pages.length))}　${last ? LENS_TEXT.prepLast : LENS_TEXT.prepNext}`,
          status: statusFor(layout, v, true),
        },
        images: {},
      }
    }
    case 'paused': {
      const layout = pausedLayout()
      return {
        layout,
        text: { main: LENS_TEXT.paused, status: statusFor(layout, v, true) },
        images: { aperture: apertureBitmap('paused') },
      }
    }
    case 'endConfirm': {
      const layout = endConfirmLayout()
      const recheck = s.recheck === 'required'
      const note =
        v.endWarning === 'blocked'
          ? LENS_TEXT.endMinutesWarning
          : v.endWarning === 'limited'
            ? LENS_TEXT.endMinutesLimited
            : recheck
              ? LENS_TEXT.endMinutesChanged
              : ''
      const prompt = [note, recheck ? LENS_TEXT.endRecheck : LENS_TEXT.endConfirm].filter(Boolean).join('\n')
      return {
        layout,
        text: {
          main: wrapLines(prompt, roleInnerWidth(layout, 'main')).join('\n'),
          status: statusFor(layout, v, true),
        },
        images: {},
      }
    }
  }
}
