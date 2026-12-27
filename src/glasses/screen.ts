import type { CueState } from '../db'
import { CAPTIONS_ONLY_ID, isAnswerLast, type Mode, TRANSLATE_ID } from '../modes'
import type { Gesture } from './input'
import { clampListItem, LIMITS } from './layout'
import { LENS_TEXT } from './strings'
import { captionText, prepareCueText } from './text'

/**
 * Lens screen state machine (SPEC §5.1, §5.4). Pure reducer: (state, input, context) →
 * (state, effects). Effects are performed by the session/lifecycle code; this module never
 * touches the bridge, the STT or the LLM.
 */

export type LiveKind = 'session' | 'captions'
export type BackScreen = { readonly kind: 'session' } | { readonly kind: 'captions' } | PausedScreen
export type PausedScreen = { readonly kind: 'paused'; readonly live: LiveKind }

export type Screen =
  | { readonly kind: 'start' }
  /** First session ever: hint card over the live session (I-037). */
  | { readonly kind: 'hint' }
  | { readonly kind: 'session' }
  | { readonly kind: 'captions' }
  | { readonly kind: 'menu' }
  | { readonly kind: 'lensMenu' }
  /** index 0 = newest cue. */
  | { readonly kind: 'history'; readonly index: number }
  | { readonly kind: 'prepNote'; readonly page: number }
  /** Minutes (SPEC §18.5); index 0 = newest item. */
  | { readonly kind: 'minutes'; readonly index: number }
  | PausedScreen
  | {
      readonly kind: 'endConfirm'
      readonly back: BackScreen
      readonly until: number
      /** A changed minutes warning requires a fresh prompt before End can be confirmed. */
      readonly recheck?: 'required' | 'renewed'
    }

export interface LensState {
  readonly screen: Screen
  /** Mode shown on Start (index into context.modes). */
  readonly modeIndex: number
}

export const INITIAL_LENS: LensState = { screen: { kind: 'start' }, modeIndex: 0 }

export const END_CONFIRM_MS = 5000

export type ActionItem =
  | { readonly kind: 'quickAction'; readonly id: string; readonly label: string }
  | { readonly kind: 'prepNote' }
  | { readonly kind: 'minutes' }
  | { readonly kind: 'summary' }
  | { readonly kind: 'followup' }
  | { readonly kind: 'pause' }
  | { readonly kind: 'end' }

export type LensMenuItem =
  | { readonly kind: 'toggleTranslation'; readonly hidden: boolean }
  | { readonly kind: 'cueState'; readonly state: CueState }
  | { readonly kind: 'typeSession' }
  | { readonly kind: 'retryStt' }

/** Actions menu (SPEC §5.4): quick actions, 準備メモ (only with a session context, §6.1), 議事録 (§18.5), 要約, 一時停止, セッション終了. */
export function actionsMenu(mode: Pick<Mode, 'quickActions'>, sessionContext: string): ActionItem[] {
  return [
    ...mode.quickActions.map(
      ({ id, label, prompt }): ActionItem => ({
        kind: 'quickAction',
        id,
        label: isAnswerLast({ id, label, prompt }) ? LENS_TEXT.menuAnswerLast : label,
      }),
    ),
    ...(prepareCueText(sessionContext).trim() !== '' ? [{ kind: 'prepNote' } as const] : []),
    { kind: 'minutes' },
    { kind: 'summary' },
    { kind: 'followup' },
    { kind: 'pause' },
    { kind: 'end' },
  ]
}

/** Lens menu (SPEC §5.4 LONG_PRESS): cues pause 10 min / quiet / off / resume / STT reconnect. */
export const LENS_MENU: readonly LensMenuItem[] = [
  { kind: 'cueState', state: 'paused' },
  { kind: 'cueState', state: 'quiet' },
  { kind: 'cueState', state: 'off' },
  { kind: 'cueState', state: 'on' },
  { kind: 'retryStt' },
]

export function actionItemText(item: ActionItem): string {
  switch (item.kind) {
    case 'quickAction':
      return item.label
    case 'prepNote':
      return LENS_TEXT.menuPrepNote
    case 'minutes':
      return LENS_TEXT.menuMinutes
    case 'followup':
      return LENS_TEXT.menuDraft
    case 'summary':
      return LENS_TEXT.menuSummary
    case 'pause':
      return LENS_TEXT.menuPause
    case 'end':
      return LENS_TEXT.menuEnd
  }
}

export function lensMenuText(item: LensMenuItem): string {
  if (item.kind === 'toggleTranslation') return item.hidden ? LENS_TEXT.showTranslation : LENS_TEXT.hideTranslation
  if (item.kind === 'typeSession') return LENS_TEXT.lensType
  if (item.kind === 'retryStt') return LENS_TEXT.lensSttRetry
  switch (item.state) {
    case 'paused':
      return LENS_TEXT.lensCuePause
    case 'quiet':
      return LENS_TEXT.lensCueQuiet
    case 'off':
      return LENS_TEXT.lensCueOff
    case 'on':
      return LENS_TEXT.lensCueOn
  }
}

export interface LensContext {
  /** Start-screen mode order (categories grouped by the caller), incl. 字幕のみ. */
  readonly modes: readonly Pick<Mode, 'id'>[]
  readonly sttGaveUp: boolean
  readonly cueVisible: boolean
  readonly cueLastPage: boolean
  readonly historyCount: number
  readonly minutesCount: number
  /** Pages of the prep note view; 0 = empty note. */
  readonly prepPages: number
  readonly actions: readonly ActionItem[]
  readonly lensMenu: readonly LensMenuItem[]
  /** First session ever: show the hint card once (I-037). */
  readonly hintPending: boolean
  readonly now: number
}

export type Effect =
  | { readonly kind: 'startSession'; readonly modeId: string }
  /** `shutDownPageContainer(1)`: the OS asks the user to confirm the exit. */
  | { readonly kind: 'exitApp' }
  | { readonly kind: 'cueNextPage' }
  | { readonly kind: 'cueDismiss' }
  | { readonly kind: 'runQuickAction'; readonly id: string }
  | { readonly kind: 'runSummary' }
  | { readonly kind: 'liveDraft' }
  | { readonly kind: 'pause' }
  | { readonly kind: 'resume' }
  | { readonly kind: 'endSession' }
  | { readonly kind: 'typeSession' }
  | { readonly kind: 'retryStt' }
  | { readonly kind: 'toggleTranslation' }
  | { readonly kind: 'setCueState'; readonly state: CueState }
  | { readonly kind: 'hintSeen' }
  /** Start CLICK on 翻訳 (SPEC §17.2): the lens stays on Start until translation owns it. */
  | { readonly kind: 'startTranslation' }

export type LensEvent = Gesture | { readonly kind: 'tick' }

export interface Step {
  readonly state: LensState
  readonly effects: readonly Effect[]
}

const stay = (state: LensState): Step => ({ state, effects: [] })
const go = (state: LensState, screen: Screen, ...effects: Effect[]): Step => ({ state: { ...state, screen }, effects })

/** Exactly the item names the native list shows (glyph-safe, byte-clamped, item limit). */
export function listLabels(texts: readonly string[]): string[] {
  return texts.slice(0, LIMITS.listItems).map((t) => clampListItem(captionText(t).replace(/\n/g, ' ').trim() || '?'))
}
export const actionMenuLabels = (items: readonly ActionItem[]): string[] => listLabels(items.map(actionItemText))
export const lensMenuLabels = (items: readonly LensMenuItem[]): string[] => listLabels(items.map(lensMenuText))

/**
 * Native list CLICK → item index, -1 = no action. Index when given; else the one displayed label
 * equal to the name (unmatched or ambiguous name = -1); with neither, 0 (the host omits zero values).
 */
export function resolveListIndex(g: Extract<Gesture, { kind: 'click' }>, labels: readonly string[]): number {
  const index = g.listIndex
  if (index !== undefined) return Number.isInteger(index) && index >= 0 && index < labels.length ? index : -1
  if (g.listName !== undefined) {
    const i = labels.indexOf(g.listName)
    return i >= 0 && labels.lastIndexOf(g.listName) === i ? i : -1
  }
  return labels.length > 0 ? 0 : -1
}

function endConfirm(back: BackScreen, now: number): Screen {
  return { kind: 'endConfirm', back, until: now + END_CONFIRM_MS }
}

function startOf(state: LensState, ctx: LensContext): Step {
  const n = ctx.modes.length
  const mode = n > 0 ? ctx.modes[((state.modeIndex % n) + n) % n] : undefined
  if (!mode) return stay(state)
  if (mode.id === TRANSLATE_ID) return { state, effects: [{ kind: 'startTranslation' }] }
  const effect: Effect = { kind: 'startSession', modeId: mode.id }
  if (mode.id === CAPTIONS_ONLY_ID) return go(state, { kind: 'captions' }, effect)
  return go(state, { kind: ctx.hintPending ? 'hint' : 'session' }, effect)
}

function cycle(state: LensState, ctx: LensContext, d: number): Step {
  const n = ctx.modes.length
  if (n === 0) return stay(state)
  return stay({ ...state, modeIndex: (((state.modeIndex + d) % n) + n) % n })
}

/** One gesture or timer tick. The controller handles §36 before this reducer. */
export function reduce(state: LensState, ev: LensEvent, ctx: LensContext): Step {
  const s = state.screen
  const SESSION: Screen = { kind: 'session' }
  switch (s.kind) {
    case 'start':
      switch (ev.kind) {
        case 'click':
          return startOf(state, ctx)
        case 'scrollUp':
          return cycle(state, ctx, -1)
        case 'scrollDown':
          return cycle(state, ctx, 1)
        case 'doubleClick':
          return { state, effects: [{ kind: 'exitApp' }] }
        default:
          return stay(state)
      }

    case 'hint':
      return ev.kind === 'click' ? go(state, SESSION, { kind: 'hintSeen' }) : stay(state)

    case 'session':
      switch (ev.kind) {
        case 'click':
          if (!ctx.cueVisible) return stay(state)
          return { state, effects: [{ kind: ctx.cueLastPage ? 'cueDismiss' : 'cueNextPage' }] }
        case 'scrollUp':
          return go(state, { kind: 'menu' })
        case 'scrollDown':
          return ctx.lensMenu.some((i) => i.kind === 'cueState')
            ? go(state, { kind: 'history', index: 0 })
            : stay(state)
        case 'doubleClick':
          return go(state, endConfirm({ kind: 'session' }, ctx.now))
        case 'longPress':
          return ctx.sttGaveUp ? { state, effects: [{ kind: 'retryStt' }] } : go(state, { kind: 'lensMenu' })
        default:
          return stay(state)
      }

    case 'captions':
      switch (ev.kind) {
        case 'doubleClick':
          return go(state, endConfirm({ kind: 'captions' }, ctx.now))
        case 'longPress':
          return ctx.sttGaveUp ? { state, effects: [{ kind: 'retryStt' }] } : stay(state)
        default:
          return stay(state)
      }

    case 'menu':
      switch (ev.kind) {
        case 'click': {
          const item = ctx.actions[resolveListIndex(ev, actionMenuLabels(ctx.actions))]
          if (!item) return stay(state)
          switch (item.kind) {
            case 'quickAction':
              return go(state, SESSION, { kind: 'runQuickAction', id: item.id })
            case 'prepNote':
              return ctx.prepPages > 0 ? go(state, { kind: 'prepNote', page: 0 }) : stay(state)
            case 'minutes':
              return go(state, { kind: 'minutes', index: 0 })
            case 'followup':
              return go(state, SESSION, { kind: 'liveDraft' })
            case 'summary':
              return go(state, SESSION, { kind: 'runSummary' })
            case 'pause':
              return go(state, { kind: 'paused', live: 'session' }, { kind: 'pause' })
            case 'end':
              return go(state, endConfirm({ kind: 'session' }, ctx.now))
          }
          return stay(state)
        }
        case 'doubleClick':
          return go(state, SESSION)
        default:
          return stay(state) // scroll moves the native list selection on the glasses
      }

    case 'lensMenu':
      switch (ev.kind) {
        case 'click': {
          const item = ctx.lensMenu[resolveListIndex(ev, lensMenuLabels(ctx.lensMenu))]
          if (!item) return stay(state)
          return go(state, SESSION, item.kind !== 'cueState' ? item : { kind: 'setCueState', state: item.state })
        }
        case 'doubleClick':
          return go(state, SESSION)
        default:
          return stay(state)
      }

    case 'history':
      switch (ev.kind) {
        case 'click':
        case 'doubleClick':
          return go(state, SESSION)
        case 'scrollUp':
          return go(state, { kind: 'history', index: Math.max(0, s.index - 1) })
        case 'scrollDown':
          return go(state, { kind: 'history', index: Math.max(0, Math.min(ctx.historyCount - 1, s.index + 1)) })
        default:
          return stay(state)
      }

    case 'minutes':
      switch (ev.kind) {
        case 'click':
        case 'doubleClick':
          return go(state, SESSION)
        case 'scrollUp':
          return go(state, { kind: 'minutes', index: Math.max(0, s.index - 1) })
        case 'scrollDown':
          return go(state, { kind: 'minutes', index: Math.max(0, Math.min(ctx.minutesCount - 1, s.index + 1)) })
        default:
          return stay(state)
      }

    case 'prepNote':
      switch (ev.kind) {
        case 'click':
          return s.page + 1 < ctx.prepPages ? go(state, { kind: 'prepNote', page: s.page + 1 }) : go(state, SESSION)
        case 'doubleClick':
          return go(state, SESSION)
        default:
          return stay(state)
      }

    case 'paused':
      switch (ev.kind) {
        case 'click':
          // The controller enters live only after the previous mic close is confirmed.
          return go(state, s, { kind: 'resume' })
        case 'doubleClick':
          return go(state, endConfirm(s, ctx.now))
        default:
          return stay(state)
      }

    case 'endConfirm':
      switch (ev.kind) {
        case 'doubleClick':
          if (s.recheck === 'required') return go(state, { ...s, recheck: 'renewed', until: ctx.now + END_CONFIRM_MS })
          if (ctx.now < s.until) return go(state, { kind: 'start' }, { kind: 'endSession' })
          return go(state, endConfirm(s.back, ctx.now)) // late: this is a new first double-click
        case 'click':
          return go(state, s.back)
        case 'tick':
          return ctx.now >= s.until ? go(state, s.back) : stay(state)
        default:
          return stay(state)
      }
  }
}

/** When the reducer needs a `tick` (end-confirm timeout), or null. */
export function lensDeadline(state: LensState): number | null {
  return state.screen.kind === 'endConfirm' ? state.screen.until : null
}

/** External transitions (phone start/pause/resume/end, restore). */
export function enterLive(state: LensState, live: LiveKind): LensState {
  return { ...state, screen: { kind: live } }
}
export function enterPaused(state: LensState, live: LiveKind): LensState {
  return { ...state, screen: { kind: 'paused', live } }
}
export function toStart(state: LensState): LensState {
  return { ...state, screen: { kind: 'start' } }
}
/** Which live screen a state belongs to (null on Start). */
export function liveOf(screen: Screen): LiveKind | null {
  switch (screen.kind) {
    case 'start':
      return null
    case 'captions':
      return 'captions'
    case 'paused':
      return screen.live
    case 'endConfirm':
      return screen.back.kind === 'paused' ? screen.back.live : screen.back.kind
    default:
      return 'session'
  }
}
