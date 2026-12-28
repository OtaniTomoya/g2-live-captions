import { containsStoredKey, type Settings } from '../config'
import { type Credit, fetchPortrait, type Portrait, type PortraitRequest } from '../cues/portrait'
import type { CueState, Speaker } from '../db'
import type { ApertureState } from '../glasses/aperture'
import {
  type CueViewState,
  clearCues,
  clickCue,
  cueDeadline,
  dismissCue,
  initialCueView,
  type LensCue,
  pushCue,
  renderCue,
  tickCue,
  updateCue,
} from '../glasses/cue-view'
import {
  composeFrame,
  type EndWarning,
  type Frame,
  type HistoryItem,
  type LensMinute,
  prepNotePages,
} from '../glasses/frame'
import type { Gesture } from '../glasses/input'
import { CAPTION_LINES, captionInnerWidth, STRIP_LINES } from '../glasses/layout'
import {
  type ActionItem,
  actionMenuLabels,
  type Effect,
  enterLive,
  enterPaused,
  INITIAL_LENS,
  LENS_MENU,
  type LensState,
  type LiveKind,
  lensDeadline,
  liveOf,
  reduce,
  toStart,
} from '../glasses/screen'
import { presentationText, romanize } from '../glasses/text'
import { captionLines, INITIAL_QUIET } from '../glasses/transcript-view'
import { abortable, realTimers, type Timers } from '../llm/client'
import type { Mode } from '../modes'
import { type SpeechSource, TranscriptStore } from '../transcript/store'

/**
 * Lens presentation for the lifecycle (SPEC §5): lens screen state machine, cue area, captions
 * view and timers → composed frames. Session effects of gestures go to `onEffect`; the cue-area
 * effects (next page / dismiss) are handled here. No bridge, STT or LLM access.
 */

/** Speech aperture: shown this long after the last partial/final (SPEC §5.2). */
export const SPEECH_WINDOW_MS = 1500
/** Speech aperture frame step; 2/s keeps the shared image lane (≤ 4/s) free for cue icons. */
export const APERTURE_FRAME_MS = 500
/** Display-only transcript kept for the lens (captions use the newest lines only). */
const DISPLAY_LIMITS = { maxSegments: 200, maxChars: 20_000, maxSegmentChars: 2000 }
// Remove links from the display copy before truncation, segment and sentence
// boundaries. The session transcript and translation input retain the original.
function lensSpeech(source: string) {
  const latin = romanize(source)
  const plain = presentationText(latin)
  return plain === latin ? source : plain
}
/** Action ids remembered per session so a dismissed/cleared/dropped result never comes back. */
const ACTION_IDS_MAX = 200
type HistoryCue = HistoryItem & { readonly id: number }

export interface LensSession {
  readonly support?: boolean
  readonly kind: LiveKind
  readonly modeName: string
  /** Shown by the 準備メモ view (SPEC §5.1, §6.1); empty in this build. */
  readonly sessionContext: string
  readonly actions: readonly ActionItem[]
}

export interface LensDriverDeps {
  readonly settings?: () => Settings
  readonly photosEnabled?: () => boolean
  readonly photoResult?: (id: string, credit: Credit | null) => void
  readonly translation?: () => import('../translate/live').LiveTranslation | undefined
  readonly show: (frame: Frame) => void
  readonly searchEnabled?: () => boolean
  readonly routeNotice?: ((id: string) => string) | undefined
  readonly memoryEnabled?: () => boolean
  readonly portraitEnabled?: () => boolean
  readonly display: () => Settings['display']
  readonly onEffect: (e: Effect) => void
  readonly now: () => number
  readonly timers?: Timers
}

export class LensDriver {
  private lens: LensState = INITIAL_LENS
  private modes: readonly Mode[] = []
  private session: LensSession | null = null
  private status: string | null = null
  private endWarning: EndWarning = null
  private cue: CueViewState
  private captions = new TranscriptStore(null, DISPLAY_LIMITS)
  private history: readonly HistoryCue[] = []
  /** Newest first (SPEC §18.5). */
  private minutes: readonly LensMinute[] = []
  /** Quick-action / 要約 ids already put on the lens this session (independent of visibility). */
  private actionIds = new Set<string>()
  private sttGaveUp = false
  private noInput = false
  private hintPending = false
  private lastSpeechAt = Number.NEGATIVE_INFINITY
  private frameNo = 0
  private timer: unknown = null
  private timerAt = 0
  private disposed = false
  private lastFrame: Frame | null = null
  private readonly timers: Timers

  constructor(private readonly d: LensDriverDeps) {
    this.timers = d.timers ?? realTimers
    this.cue = initialCueView(d.display().cueWidth)
  }

  /** Status line text exactly as last composed for the lens ('' when none). */
  get statusLine(): string {
    return this.lastFrame?.text.status ?? ''
  }

  get currentCueId() {
    return this.cue.current?.cue.id
  }

  get screen(): LensState['screen'] {
    return this.lens.screen
  }

  /** Start-screen modes (start order) and the one to preselect. */
  setModes(modes: readonly Mode[], activeModeId: string, followActive = false): void {
    const prevId = this.modes[this.lens.modeIndex]?.id
    this.modes = modes
    // followActive: the phone changed activeModeId; the glasses selection follows it (SPEC §5.1).
    const keep = !followActive && this.lens.screen.kind === 'start' && prevId !== undefined ? prevId : activeModeId
    const i = modes.findIndex((m) => m.id === keep)
    this.lens = { ...this.lens, modeIndex: Math.max(0, i) }
    this.render()
  }

  setStatus(text: string | null, endWarning: EndWarning = null): void {
    this.status = text
    // Preserve CLICK as cancel even from Pause. A changed warning voids the previous confirmation.
    const screen = this.lens.screen
    if (screen.kind === 'endConfirm' && endWarning !== this.endWarning)
      this.lens = { ...this.lens, screen: { ...screen, recheck: 'required' } }
    this.endWarning = endWarning
    this.render()
  }

  setFlags(f: { readonly sttGaveUp?: boolean; readonly noInput?: boolean; readonly hintPending?: boolean }): void {
    if (f.sttGaveUp !== undefined) this.sttGaveUp = f.sttGaveUp
    if (f.noInput !== undefined) this.noInput = f.noInput
    if (f.hintPending !== undefined) this.hintPending = f.hintPending
    this.render()
  }

  /** Newest first; quiet and still-streaming cues are left out by the caller. */
  setHistory(items: readonly HistoryCue[]): void {
    const s = this.lens.screen
    if (s.kind === 'history') {
      // A streamed action can finish between existing entries. Counts and labels cannot identify the selection.
      const selected = this.history[s.index]
      const index = selected
        ? Math.max(
            0,
            items.findIndex((c) => c.id === selected.id),
          )
        : 0
      if (s.index !== index) this.lens = { ...this.lens, screen: { kind: 'history', index } }
    }
    this.history = items
    this.render()
  }

  /** Oldest first, as the session keeps them; an open minutes screen keeps its item (SPEC §18.5). */
  setMinutes(items: readonly LensMinute[]): void {
    const shown = this.minutes.length
    const added = items.length - shown
    this.minutes = [...items].reverse()
    const s = this.lens.screen
    // An empty screen showed no item, so the first batch opens on the newest (index stays 0).
    if (s.kind === 'minutes' && added > 0 && shown > 0)
      this.lens = { ...this.lens, screen: { kind: 'minutes', index: s.index + added } }
    this.render()
  }

  /**
   * Live screen of a (re)started session. A screen the reducer already moved to (hint, menu) is
   * kept; a phone start shows the first-session hint card like a glasses start (I-037).
   */
  live(session: LensSession): void {
    this.session = session
    const cur = this.lens.screen
    const fromPaused = cur.kind === 'paused' || (cur.kind === 'endConfirm' && cur.back.kind === 'paused')
    if (cur.kind === 'start' && session.kind === 'session' && this.hintPending)
      this.lens = { ...this.lens, screen: { kind: 'hint' } }
    else if (liveOf(cur) !== session.kind || fromPaused) this.lens = enterLive(this.lens, session.kind)
    this.render()
  }

  /**
   * Paused screen; also the restore offer (CLICK 再開, DOUBLE_CLICK end confirm). An open end
   * confirm stays, but its cancel/timeout now returns to the paused screen.
   */
  paused(session: LensSession): void {
    this.withdrawPhotos()
    this.session = session
    const cur = this.lens.screen
    if (cur.kind === 'endConfirm')
      this.lens = { ...this.lens, screen: { ...cur, back: { kind: 'paused', live: session.kind } } }
    else if (cur.kind !== 'paused') this.lens = enterPaused(this.lens, session.kind)
    this.render()
  }

  /** Save the display window only for a failed End, never on the new Start screen. */
  captionsForRetry(): () => void {
    const now = this.d.now()
    this.applyQuiet(now)
    const captions = this.captions
    const lastSpeechAt = this.lastSpeechAt
    captions.setPartial('', 'unknown', now, now)
    captions.setPartial('', 'other', now, now, 'tab')
    return () => {
      this.captions = captions
      this.lastSpeechAt = lastSpeechAt
      this.render()
    }
  }

  /** Session gone: Start screen, empty cue area and captions. */
  idle(): void {
    this.session = null
    this.lens = toStart(this.lens)
    this.cue = initialCueView(this.d.display().cueWidth)
    this.captions = new TranscriptStore(null, DISPLAY_LIMITS)
    this.history = []
    this.minutes = []
    this.endWarning = null
    this.actionIds = new Set()
    this.sttGaveUp = false
    this.noInput = false
    this.lastSpeechAt = Number.NEGATIVE_INFINITY
    this.render()
  }

  // ---- transcript ---------------------------------------------------------------------

  private staleTranslation(source: SpeechSource, startMs: number, text: string, language?: string) {
    const t = this.d.translation?.()
    if (!t?.active || t.hidden || (source === 'tab' && !t.tabEnabled)) return false
    const now = this.d.now()
    if (!t.engine.skipReason(startMs, now) || !t.languageFor(language ? { text, language } : { text })) return false
    // Late untranslated captions can arrive out of order. Ignore future times after clock rollback.
    const display = this.d.display()
    if (!display.transcriptStrip) return false
    this.applyQuiet(now)
    // Project the session strip even while a menu temporarily covers it.
    let newer = false
    captionLines(
      {
        segments: this.captionSegments((starts) => {
          if (starts.some((time) => startMs < time && time <= now)) newer = true
        }),
        partial: null,
      },
      INITIAL_QUIET,
      {
        width: captionInnerWidth(display.captionWidth),
        maxLines: STRIP_LINES,
        hideOwnWords: display.hideOwnWords,
        clearAfterQuietSec: display.clearAfterQuietSec,
        now,
      },
    )
    return newer
  }

  partial(
    text: string,
    speaker: Speaker,
    startMs: number,
    language?: string,
    speechStart = startMs,
    source: SpeechSource = 'mic',
  ): void {
    // Keep the result start for clearing a partial even if the final has less reliable word timing.
    if (text && this.staleTranslation(source, speechStart, text, language)) return
    const now = this.d.now()
    this.captions.setPartial(lensSpeech(text), speaker, startMs, now, source)
    if (text.trim() !== '') this.lastSpeechAt = now
    this.render()
  }

  final(
    text: string,
    speaker: Speaker,
    startMs: number,
    endMs: number,
    language?: string,
    source: SpeechSource = 'mic',
  ) {
    if (this.staleTranslation(source, startMs, text, language)) {
      const p = source === 'tab' ? this.captions.tabPartial : this.captions.partial
      if (p && p.startMs <= startMs) this.partial('', speaker, startMs, undefined, startMs, source)
      return []
    }
    const previous = this.captions.lastId
    const now = this.d.now()
    if (this.captions.addFinal(lensSpeech(text), speaker, startMs, endMs, now, source)) this.lastSpeechAt = now
    this.render()
    return this.captions.finalsSince(previous).segments
  }

  gap(from: number, to: number, scope: 'mic' | 'all' = 'all'): void {
    this.captions.markGap(from, to, scope)
    this.render()
  }

  // ---- cues ---------------------------------------------------------------------------

  /** Automatic cue: drawn only while the cue state is `on`. */
  pushCue(cue: LensCue, state: CueState): void {
    this.cue = pushCue(this.cue, cue, this.d.now(), this.d.display().cueWidth, state)
    this.render()
  }

  /**
   * Quick action / 要約 (explicit request): drawn in every cue state. Pushed once per id; later
   * tokens only update it while still on the lens (a dismissed or cleared result stays off).
   */
  action(cue: LensCue): void {
    const now = this.d.now()
    if (this.actionIds.has(cue.id)) this.cue = updateCue(this.cue, cue.id, cue.text, cue.streaming, now, cue)
    else {
      this.actionIds.add(cue.id)
      if (this.actionIds.size > ACTION_IDS_MAX) this.actionIds.delete(this.actionIds.values().next().value as string)
      this.cue = pushCue(this.cue, cue, now, this.d.display().cueWidth, 'on')
    }
    this.render()
  }

  expireMeeting(session: LensSession, history: readonly HistoryCue[]): void {
    this.session = session
    const screen = this.lens.screen
    if (screen.kind === 'menu' || screen.kind === 'prepNote' || screen.kind === 'history')
      this.lens = enterLive(this.lens, session.kind)
    this.cue = { ...this.cue, queue: this.cue.queue.filter((c) => c.kind !== 'cue') }
    if (this.cue.current?.cue.kind === 'cue') this.cue = dismissCue(this.cue, this.d.now(), this.d.display().cueWidth)
    this.setHistory(history)
  }

  withdrawPhotos(): void {
    const queue = this.cue.queue.filter((cue) => !cue.id.startsWith('photo:'))
    this.cue = { ...this.cue, queue }
    if (this.cue.current?.cue.id.startsWith('photo:'))
      this.cue = dismissCue(this.cue, this.d.now(), this.d.display().cueWidth)
  }

  /** A failed quick action leaves the lens (the status line says why). */
  actionFailed(id: string): void {
    if (this.cue.current?.cue.id === id) this.cue = dismissCue(this.cue, this.d.now(), this.d.display().cueWidth)
    else this.cue = { ...this.cue, queue: this.cue.queue.filter((c) => c.id !== id) }
    this.render()
  }

  /** Cue state left `on`: nothing more on the lens. */
  clearCues(): void {
    this.cue = clearCues(this.cue)
    this.render()
  }

  // ---- input --------------------------------------------------------------------------

  input(g: Gesture, accept?: (effect: Effect) => boolean): void {
    if (this.disposed) return
    const step = reduce(this.lens, g, this.context())
    // Drop the entire transition before changing screens. Re-send stale text, never replay the tap.
    if (accept && !step.effects.every(accept)) {
      this.render()
      return
    }
    this.lens = step.state
    for (const e of step.effects) {
      if (e.kind === 'cueNextPage' || e.kind === 'cueDismiss')
        this.cue = clickCue(this.cue, this.d.now(), this.d.display().cueWidth)
      else this.d.onEffect(e)
    }
    this.render()
  }

  private photo: { request: PortraitRequest; job: AbortController; value?: Portrait } | undefined
  private readonly attempted = new WeakSet<PortraitRequest>()
  private syncPhoto() {
    const cue = this.cue.current?.cue
    const request = cue?.portrait
    if (this.photo && (this.photo.request !== request || request?.signal.aborted || !this.d.photosEnabled?.())) {
      this.photo.job.abort()
      this.photo = undefined
    }
    if (
      !request ||
      request.signal.aborted ||
      this.photo ||
      this.attempted.has(request) ||
      this.lens.screen.kind !== 'session' ||
      !this.d.photosEnabled?.()
    )
      return
    this.attempted.add(request)
    const job = new AbortController()
    this.photo = { request, job }
    request.signal.addEventListener('abort', () => this.render(), { once: true, signal: job.signal })
    const signal = AbortSignal.any([request.signal, job.signal, AbortSignal.timeout(6000)])
    void abortable(fetchPortrait(request, signal), signal)
      .catch(() => null)
      .then((result) => {
        if (this.photo?.job !== job || request.signal.aborted || !this.d.photosEnabled?.()) return
        if (result) this.photo.value = result
        this.d.photoResult?.(cue.id, result?.credit ?? null)
        this.render()
      })
  }
  photoWriteFailed(bitmap: Portrait['bitmap']) {
    const id = this.cue.current?.cue.id
    if (!id || this.photo?.value?.bitmap !== bitmap) return
    delete this.photo.value
    this.d.photoResult?.(id, null)
    this.render()
  }
  dispose(): void {
    this.photo?.job.abort()
    this.photo = undefined
    this.disposed = true
    this.clearTimer()
  }

  // ---- rendering ----------------------------------------------------------------------

  private actions(): readonly ActionItem[] {
    const actions = this.session?.actions ?? []
    if (this.lens.screen.kind !== 'menu') return actions
    const settings = this.d.settings?.()
    if (!settings) return actions
    const labels = actionMenuLabels(actions)
    const used = new Set(labels)
    const sensitive = (s: string) =>
      containsStoredKey(s, settings) || containsStoredKey(s.replace(/\s/gu, ''), settings)
    return actions.map((item, i) => {
      const label = labels[i]
      if (item.kind !== 'quickAction' || !label) return item
      const transformedCollision = label !== item.label && labels.some((other, j) => i !== j && label === other)
      if (!sensitive(label) && !transformedCollision) return item
      // A key may even be part of the placeholder. Single kana provide more
      // independent alternatives than the maximum number of keys and menu items.
      for (const candidate of [
        '非表示',
        ...Array.from({ length: 20 }, (_, n) => '非表示' + (n + 1)),
        ...Array.from({ length: 80 }, (_, n) => String.fromCodePoint(0x3041 + n)),
      ]) {
        if (used.has(candidate) || sensitive(candidate)) continue
        used.add(candidate)
        return { ...item, label: candidate }
      }
      throw new Error()
    })
  }

  private menu(): typeof LENS_MENU {
    if (this.session?.support === false) return [{ kind: 'retryStt' }, { kind: 'typeSession' }]
    const t = this.d.translation?.()
    return [
      ...LENS_MENU,
      ...(t?.active ? [{ kind: 'toggleTranslation' as const, hidden: t.hidden }] : []),
      { kind: 'typeSession' },
    ]
  }
  private context() {
    const r = renderCue(this.cue)
    return {
      modes: this.modes,
      sttGaveUp: this.sttGaveUp,
      cueVisible: this.cue.current !== null,
      cueLastPage: r.lastPage,
      historyCount: this.history.length,
      minutesCount: this.minutes.length,
      prepPages: prepNotePages(this.session?.sessionContext ?? '').length,
      actions: this.actions(),
      lensMenu: this.menu(),
      hintPending: this.hintPending,
      now: this.d.now(),
    }
  }

  private aperture(now: number): ApertureState {
    if (this.noInput) return 'noInput'
    return now - this.lastSpeechAt < SPEECH_WINDOW_MS ? 'speech' : 'silent'
  }

  /** Display-only quiet clearing (SPEC §5.3 字幕を消す): the display store starts over. */
  private applyQuiet(now: number): void {
    const sec = this.d.display().clearAfterQuietSec
    const last = this.captions.lastActivityAt
    if (
      sec > 0 &&
      last > 0 &&
      now - last >= sec * 1000 &&
      (this.captions.lastId > 0 || this.captions.partial || this.captions.tabPartial)
    )
      this.captions = new TranscriptStore(null, DISPLAY_LIMITS)
  }

  private captionSegments(visible?: (starts: readonly number[]) => void) {
    const t = this.d.translation?.()
    const lines = this.captions.captionLines({
      hideSelf: this.d.display().hideOwnWords,
      maxLines: CAPTION_LINES,
      ...(t?.active && !t.hidden
        ? { translation: (seg: import('../transcript/store').Segment) => t.caption(seg) }
        : {}),
    })
    return lines
      .map((l) => ({
        ...(l.source && { source: l.source }),
        translated: !!l.translated,
        text: l.text + l.partial,
        speaker: l.speaker,
        onVisible: () => {
          if (l.starts) visible?.(l.starts)
        },
      }))
      .filter((l) => l.text.trim() !== '')
  }

  render(): void {
    if (this.disposed) return
    const now = this.d.now()
    const display = this.d.display()
    const step = reduce(this.lens, { kind: 'tick' }, this.context())
    this.lens = step.state
    this.cue = tickCue(this.cue, now, display.cueHoldSec, display.cueWidth, this.lens.screen.kind === 'session')
    this.applyQuiet(now)
    this.syncPhoto()
    const frame = composeFrame({
      ...(this.photo?.value ? { portrait: this.photo.value.bitmap } : {}),
      lens: this.lens,
      modes: this.modes,
      searchEnabled: !!this.d.searchEnabled?.(),
      routeNotice: this.d.routeNotice,
      memoryEnabled: !!this.d.memoryEnabled?.(),
      portraitEnabled: !!this.d.portraitEnabled?.(),
      activeModeName: this.session?.modeName ?? '',
      status: this.status,
      endWarning: this.endWarning,
      display,
      cue: this.cue,
      transcript: {
        segments: this.captionSegments(),
        partial: null,
      },
      quiet: INITIAL_QUIET,
      now,
      aperture: this.aperture(now),
      apertureFrame: this.frameNo,
      history: this.history,
      minutes: this.minutes,
      prepNote: this.session?.sessionContext ?? '',
      actions: this.actions(),
      lensMenu: this.menu(),
    })
    this.lastFrame = frame
    this.d.show(frame)
    this.schedule(now)
  }

  private schedule(now: number): void {
    const display = this.d.display()
    const at: number[] = []
    const lens = lensDeadline(this.lens)
    if (lens !== null) at.push(lens)
    const hold = cueDeadline(this.cue, display.cueHoldSec)
    if (hold !== null) at.push(hold)
    const last = this.captions.lastActivityAt
    if (
      display.clearAfterQuietSec > 0 &&
      last > 0 &&
      (this.captions.lastId > 0 || this.captions.partial || this.captions.tabPartial)
    )
      at.push(last + display.clearAfterQuietSec * 1000)
    if (this.aperture(now) === 'speech') at.push(now + APERTURE_FRAME_MS)
    const next = at.length > 0 ? Math.min(...at) : null
    if (next === null) {
      this.clearTimer()
      return
    }
    if (this.timer !== null && this.timerAt <= next) return
    this.clearTimer()
    this.timerAt = next
    this.timer = this.timers.setTimeout(
      () => {
        this.timer = null
        if (this.d.now() - this.lastSpeechAt < SPEECH_WINDOW_MS + APERTURE_FRAME_MS) this.frameNo++
        this.render()
      },
      Math.max(0, next - now),
    )
  }

  private clearTimer(): void {
    if (this.timer !== null) this.timers.clearTimeout(this.timer)
    this.timer = null
  }
}
