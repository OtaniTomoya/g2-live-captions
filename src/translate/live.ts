import { activeStt, type LlmRecord, llmForUse, type Settings } from '../config'
import type { CueEngine } from '../cues/engine'
import { prepareCueText } from '../glasses/text'
import { LlmError } from '../llm/client'
import { STATUS_TEXT, type Status } from '../status'
import { baseLanguage } from '../stt/timeline'
import type { SttText } from '../stt/types'
import type { Segment } from '../transcript/store'
import { type EngineDeps, PAIR_NOTE, sameTarget, TranslationEngine } from './engine'
import { joinText, UNIT_CAP, type Unit, UnitBuilder, weight } from './units'

const translationWarnings = new Map<string, string>([
  [STATUS_TEXT.usageFailed, STATUS_TEXT.liveTranslationUsage],
  [STATUS_TEXT.llmAuthTranslate, STATUS_TEXT.liveTranslationAuth],
  [STATUS_TEXT.llmQuotaTranslate, STATUS_TEXT.liveTranslationQuota],
  [STATUS_TEXT.settingsMissing, STATUS_TEXT.liveTranslationConfig],
  [STATUS_TEXT.keyNeeded, STATUS_TEXT.liveTranslationKey],
  [STATUS_TEXT.llmError, STATUS_TEXT.liveTranslationFailure],
])
export function foreignLanguage(e: Pick<SttText, 'text' | 'language'>, selection: string, pinned?: string) {
  const lang = baseLanguage(e.language ?? pinned)
  if (!lang || ['ja', 'jpn', 'und', 'mul', 'zxx'].includes(lang) || (selection !== 'all' && selection !== lang))
    return null
  if (!/\p{L}/u.test(e.text) || /[\p{sc=Hiragana}\p{sc=Katakana}]/u.test(e.text.normalize('NFKC'))) return null
  return lang
}

/** One conversation. Keep translations separate from the persisted transcript and cue context. */
export class LiveTranslation {
  private readonly units = new UnitBuilder(true)
  readonly engine: TranslationEngine
  private timer: ReturnType<typeof setTimeout> | undefined
  private generation = 0
  get epoch() {
    return this.generation
  }
  private boundary = ''
  private target: LlmRecord | undefined
  private pending: Segment[] = []
  private readonly spans = new WeakMap<Segment, { ids: number[]; last: Segment }>()
  private acceptEndAfter = Infinity
  private speaker: SttText['speaker'] = 'unknown'
  private language: string | null = null
  hidden = false
  private engineStatus: Status | null = null
  get clockWarning(): boolean {
    return this.active && this.engine.clockBehind && this.engineStatus?.severity !== 'error'
  }
  get status(): Status | null {
    if (this.clockWarning) return { severity: 'warn', text: STATUS_TEXT.liveTranslationClock }
    return this.engineStatus
  }

  constructor(
    private readonly settings: () => Settings,
    private readonly now: () => number,
    transport: EngineDeps['transport'],
    cues: Pick<CueEngine, 'reserveTranslation'>,
    changed: () => void,
  ) {
    this.engine = new TranslationEngine({
      transport,
      now,
      separateUnits: true,
      onChange: changed,
      onStatus: (s) => {
        this.engineStatus = s ? { ...s, text: translationWarnings.get(s.text) ?? s.text } : null
        changed()
      },
      maxTokens: () => settings().caps.actionMaxTokens,
      takePending: () => {
        this.pending = []
        clearTimeout(this.timer)
        return this.units.flush()
      },
      reserveCall: async (signal, receipt) => {
        const reason = await cues.reserveTranslation(signal, receipt)
        if (reason === 'cap') return false
        if (reason === 'usage') throw new Error('usage')
        if (reason) throw new LlmError(reason)
        return true
      },
    })
  }
  get active() {
    return !!this.boundary
  }
  configure(enabled: boolean) {
    const s = this.settings()
    const stt = s.localSpeech ? undefined : activeStt(s)
    const key =
      enabled && s.display.liveLanguage !== 'off'
        ? JSON.stringify([
            s.display.liveLanguage,
            s.localSpeech,
            stt?.id,
            stt?.endpoint,
            stt?.model,
            stt?.languageMode,
            stt?.pinnedLanguage,
            stt?.spokenLanguages,
            stt?.restrictLanguages,
          ])
        : ''
    const target = llmForUse(s, 'translate')
    const changed = !sameTarget(target, this.target)
    if (key === this.boundary && (!key || !changed)) return
    const note = !this.epoch
      ? PAIR_NOTE.beforeStart
      : changed
        ? PAIR_NOTE.changed
        : this.active
          ? PAIR_NOTE.sourceChanged
          : PAIR_NOTE.interrupted
    this.generation++
    this.boundary = key
    this.engineStatus = null
    if (key) {
      this.target = target
      this.engine.targetChanged(changed, note)
    } else {
      for (const unit of this.units.flush()) this.engine.omit(unit, PAIR_NOTE.interrupted)
      this.engine.stop()
    }
    this.resetPending()
  }
  private resetPending() {
    clearTimeout(this.timer)
    this.acceptEndAfter = Infinity
    this.units.reset()
    this.language = null
    this.pending = []
  }
  gap() {
    if (this.active) this.emit(this.units.flush())
    this.resetPending()
  }
  languageFor(e: Pick<SttText, 'text' | 'language'>) {
    const s = this.settings()
    const stt = s.localSpeech ? undefined : activeStt(s)
    return foreignLanguage(
      e,
      s.display.liveLanguage,
      s.localSpeech ?? (stt?.languageMode === 'pinned' ? stt.pinnedLanguage : undefined),
    )
  }
  final(e: SttText, segments: readonly Segment[]) {
    if (!this.active) return
    const lang = this.languageFor(e)
    const at = this.now()
    if (e.translationEpoch !== undefined && e.translationEpoch !== this.epoch) {
      this.acceptEndAfter = Infinity
      if (lang)
        for (const unit of this.units.isolatedFinal(e.text, lang, at, e.startMs))
          this.engine.omit(unit, e.translationEpoch < 0 || e.startMs > at ? PAIR_NOTE.uncertain : undefined)
      return
    }
    if (this.engine.skipReason(e.startMs, at)) {
      this.acceptEndAfter = Infinity
      if (lang) for (const unit of this.units.isolatedFinal(e.text, lang, at, e.startMs)) this.engine.enqueue(unit, at)
      return
    }
    if (!lang) {
      this.gap()
      return
    }
    if (this.language !== lang || this.speaker !== e.speaker) this.gap()
    this.acceptEndAfter = e.startMs
    this.speaker = e.speaker
    this.language = lang
    // Keep a complete mapping between the display finals and their translation units.
    if (this.pending.length && weight(joinText(this.units.pendingText, e.text)) >= UNIT_CAP.other)
      this.emit(this.units.flush())
    this.pending.push(...segments)
    const units = this.units.final(e.text, lang, at, e.startMs)
    this.emit(units.length ? [...units, ...this.units.flush()] : units)
  }
  utteranceEnd(at: number) {
    if (this.active && at > this.acceptEndAfter) this.emit(this.units.utteranceEnd())
  }
  private emit(units: readonly Unit[]) {
    clearTimeout(this.timer)
    if (units.length) {
      const last = this.pending.at(-1)
      if (last) {
        const span = { last, ids: units.map((u) => u.id) }
        for (const seg of this.pending) this.spans.set(seg, span)
      }
      this.pending = []
    }
    for (const unit of units) this.engine.enqueue(unit)
    const deadline = this.units.deadline()
    if (deadline !== null)
      this.timer = setTimeout(() => this.emit(this.units.tick(this.now())), Math.max(0, deadline - this.now()))
  }
  caption(segment: Segment): string | undefined {
    if (!this.active || this.hidden) return
    const span = this.spans.get(segment)
    if (!span) return
    const translated = []
    for (const id of span.ids) {
      const pair = this.engine.pairs.find((p) => p.id === id)
      if (pair?.state !== 'done') return
      const text = prepareCueText(pair.translation)
      if (!text) return
      translated.push(text)
    }
    return segment === span.last ? translated.join(' ') : ''
  }
}
