import { activeStt, llmForUse, type Settings } from '../config'
import type { CueEngine } from '../cues/engine'
import { LlmError } from '../llm/client'
import type { Status } from '../status'
import { baseLanguage } from '../stt/deepgram'
import type { SttText } from '../stt/types'
import { type EngineDeps, TranslationEngine } from './engine'
import { type Unit, UnitBuilder } from './units'

export function foreignLanguage(e: Pick<SttText, 'text' | 'language'>, selection: string, pinned?: string) {
  const lang = baseLanguage(e.language ?? pinned)
  if (!lang || ['ja', 'jpn', 'und', 'mul', 'zxx'].includes(lang) || (selection !== 'all' && selection !== lang))
    return null
  if (!/\p{L}/u.test(e.text) || /[\p{sc=Hiragana}\p{sc=Katakana}]/u.test(e.text.normalize('NFKC'))) return null
  return lang
}

/** One conversation. Keep translations separate from the persisted transcript and cue context. */
export class LiveTranslation {
  private readonly units = new UnitBuilder()
  readonly engine: TranslationEngine
  private timer: ReturnType<typeof setTimeout> | undefined
  private boundary = ''
  private since = Infinity
  private speaker: SttText['speaker'] = 'unknown'
  private language: string | null = null
  private latest: number | undefined
  private partial = false
  hidden = false
  status: Status | null = null

  constructor(
    private readonly settings: () => Settings,
    private readonly now: () => number,
    transport: EngineDeps['transport'],
    cues: CueEngine,
    changed: () => void,
  ) {
    this.engine = new TranslationEngine({
      transport,
      now,
      separateUnits: true,
      onChange: changed,
      onStatus: (s) => {
        this.status = s
      },
      maxTokens: () => settings().caps.actionMaxTokens,
      takePending: () => this.units.flush(),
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
    const key =
      enabled && s.display.liveLanguage !== 'off'
        ? JSON.stringify([s.display.liveLanguage, activeStt(s), llmForUse(s, 'translate')])
        : ''
    if (key === this.boundary) return
    this.boundary = key
    this.since = key ? this.now() : Infinity
    this.resetPending()
    this.status = null
    if (key) this.engine.targetChanged()
    else this.engine.stop()
  }
  private resetPending() {
    clearTimeout(this.timer)
    this.units.reset()
    this.latest = undefined
    this.language = null
    this.partial = false
  }
  gap() {
    if (this.active) this.emit(this.units.flush())
    this.resetPending()
  }
  setPartial(value: boolean) {
    this.partial = value
  }
  final(e: SttText) {
    if (!this.active) return
    this.latest = undefined
    this.partial = false
    const s = this.settings()
    const stt = activeStt(s)
    const lang = foreignLanguage(
      e,
      s.display.liveLanguage,
      stt?.languageMode === 'pinned' ? stt.pinnedLanguage : undefined,
    )
    const at = this.now()
    if (!lang || e.startMs < this.since) {
      this.gap()
      return
    }
    if (this.language !== lang || this.speaker !== e.speaker) this.gap()
    this.speaker = e.speaker
    this.language = lang
    const units = this.engine.skipReason(e.startMs, at)
      ? this.units.isolatedFinal(e.text, lang, at, e.startMs)
      : this.units.final(e.text, lang, at, e.startMs)
    this.emit(units)
  }
  utteranceEnd() {
    if (this.active) this.emit(this.units.utteranceEnd())
  }
  private emit(units: readonly Unit[]) {
    clearTimeout(this.timer)
    for (const unit of units) this.engine.enqueue(unit)
    const deadline = this.units.deadline()
    if (deadline !== null)
      this.timer = setTimeout(() => this.emit(this.units.tick(this.now())), Math.max(0, deadline - this.now()))
    else if (units.length) this.latest = units.at(-1)?.id
  }
  caption() {
    if (
      !this.active ||
      this.hidden ||
      this.partial ||
      this.latest === undefined ||
      (this.settings().display.hideOwnWords && this.speaker === 'self')
    )
      return null
    const pair = this.engine.pairs.at(-1)
    return pair?.id === this.latest && pair.state === 'done'
      ? { text: pair.translation, speaker: this.speaker === 'self' ? ('self' as const) : ('other' as const) }
      : null
  }
}
