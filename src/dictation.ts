import { containsCredential, type Settings } from './config'
import { SttSession } from './stt/session'
import type { PcmFrame, SttEngine, SttEvent } from './stt/types'
import { joinText } from './translate/units'

export type DictationResult = { text: string } | { error: string }
export type DictationHandle = Pick<Dictation, 'finish' | 'cancel' | 'result'> & { finishingSignal?: Promise<void> }

export class Dictation {
  private readonly session = new SttSession((e) => this.receive(e))
  private readonly limit: ReturnType<typeof setTimeout>
  private readonly maxChars: number
  private previewTimer: ReturnType<typeof setTimeout> | undefined
  private quiet?: ReturnType<typeof setTimeout>
  private stable = ''
  private partial = ''
  private ended = false
  private finishing = false
  private signalFinish!: () => void
  readonly finishingSignal = new Promise<void>((resolve) => {
    this.signalFinish = resolve
  })
  private resolve!: (result: DictationResult) => void
  readonly result = new Promise<DictationResult>((resolve) => {
    this.resolve = resolve
  })

  constructor(
    private readonly settings: Settings,
    private readonly release: () => void,
    private readonly keepIsolated = false,
    private readonly liveCommand?: (text: string) => void,
  ) {
    this.maxChars = liveCommand ? 2000 : 500
    this.limit = setTimeout(() => this.finish(), liveCommand ? 300000 : 20000)
  }

  start(create: (emit: (e: SttEvent) => void) => SttEngine) {
    void this.session.start(create).catch(() => this.failed())
  }

  push(frame: PcmFrame) {
    if (frame.speaker !== 'other') this.session.current?.push(frame)
  }

  private failed() {
    if (this.settings.localSpeech)
      return this.cancel('端末内で認識できませんでした。モデルの保存状態を確認してください。')
    this.cancel('音声入力に接続できません。音声認識の設定や同時接続数を確認してください。')
  }

  private receive(e: SttEvent) {
    if (this.ended) return
    if (e.type === 'status') {
      if (!['connecting', 'listening'].includes(e.status.kind)) this.failed()
      return
    }
    if (e.type !== 'partial' && e.type !== 'final') return
    const text = e.text.trim()
    if (e.type === 'partial' && text === this.partial) return
    if (e.type === 'final') {
      this.stable = joinText(this.stable, text).trim()
      this.partial = ''
    } else this.partial = text
    if (joinText(this.stable, this.partial).trim().length > this.maxChars)
      return this.cancel(this.maxChars + '文字以内で話し直してください。')
    if (this.liveCommand) {
      if (!this.finishing && this.previewTimer === undefined)
        this.previewTimer = setTimeout(() => {
          this.previewTimer = undefined
          this.liveCommand?.(joinText(this.stable, this.partial).trim())
        }, 500)
      return
    }
    if (text && !this.session.current?.finish) {
      clearTimeout(this.quiet)
      this.quiet = setTimeout(() => this.finish(), 2000)
    }
  }

  finish() {
    if (this.ended || this.finishing) return
    const engine = this.session.current
    if (!engine?.finishDictation && !engine?.finish) return this.complete()
    this.finishing = true
    this.signalFinish()
    clearTimeout(this.previewTimer)
    clearTimeout(this.limit)
    clearTimeout(this.quiet)
    const tail = engine.finishDictation ? engine.finishDictation() : engine.finish!()
    if (!this.keepIsolated) this.release()
    void tail
      .then((lines) => {
        if (this.ended) return
        if (!lines || lines.incomplete) return this.failed()
        if (engine.finishDictation) this.partial = ''
        for (const line of lines.lines) this.stable = joinText(this.stable, line.text).trim()
        if (this.stable.length > this.maxChars) return this.cancel(this.maxChars + '文字以内で話し直してください。')
        this.complete()
      })
      .catch(() => this.failed())
  }
  private complete() {
    const text = joinText(this.stable, this.partial).trim()
    if (!text) return this.cancel('聞き取れませんでした。もう一度お試しください。')
    if (containsCredential(text, this.settings)) return this.cancel('キーを含む音声入力は使えません。')
    this.close({ text })
  }

  cancel(error = '音声入力を中止しました。') {
    this.close({ error })
  }

  private close(result: DictationResult) {
    if (this.ended) return
    this.ended = true
    clearTimeout(this.previewTimer)
    clearTimeout(this.limit)
    clearTimeout(this.quiet)
    this.stable = this.partial = ''
    void this.session.stop().catch(() => {})
    if (!this.finishing || this.keepIsolated) this.release()
    this.resolve(result)
  }
}
