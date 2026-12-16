import { activeStt, containsCredential, type Settings, validateSttRecord } from '../config'
import { type AppDB, type Receipt, takeDailyCall } from '../db'
import { Dictation } from '../dictation'
import type { Frame } from '../glasses/frame'
import type { Gesture } from '../glasses/input'
import { hubTaskLayout } from '../glasses/layout'
import { pageMarker, webAnswerText } from '../glasses/text'
import { LLM_FAILURE_MESSAGE } from '../llm/check'
import { abortable, LlmError, type LlmTransport } from '../llm/client'
import type { PcmFrame } from '../stt/types'
import type { SttFactory } from './controller'
import { readerPages, readerText } from './reader'

interface Options {
  settings: Settings
  valid: () => boolean
  db: AppDB
  now: () => number
  transport: LlmTransport
  create: SttFactory
  openMic: () => Promise<boolean>
  stopMic: () => Promise<boolean>
  show: (frame: Frame) => void
  closed: () => void
}

const link =
  /[a-z][\w+.-]*:\/\/|\b(?:https?|wss?|ftp|mailto|tel|sms|data|javascript|file|blob):|www\.|\b[\w-]+\.(?!js\b)[a-z]{2,}\b/i

const hints = {
  listening: 'タップ 停止',
  closing: 'マイクを停止中',
  review: 'タップ 送信　上 再入力',
  sending: '回答を待っています',
  answer: '上下 読む　タップ 次の質問',
  error: 'タップ 再入力',
}

export class AskTile {
  private readonly lifetime = new AbortController()
  private job: Dictation | undefined
  private phase: keyof typeof hints = 'listening'
  private pages = ['']
  private index = 0
  private readyAt = 0
  private question = ''
  private closing = Promise.resolve(true)

  constructor(private readonly d: Options) {}
  push(frame: PcmFrame) {
    this.job?.push(frame)
  }
  micFailed() {
    this.job?.cancel('グラスのマイクを確認してください。')
  }
  close() {
    if (this.lifetime.signal.aborted) return
    this.lifetime.abort()
    this.job?.cancel()
    void this.closing.then(this.d.closed)
  }
  private display(phase: keyof typeof hints, text: string) {
    if (this.lifetime.signal.aborted) return
    this.phase = phase
    this.pages = readerPages(text)
    this.index = 0
    this.draw()
  }
  draw() {
    if (this.lifetime.signal.aborted) return
    this.readyAt = performance.now() + 700
    const next = this.phase === 'review' && this.index + 1 < this.pages.length
    const title = this.phase === 'answer' ? '回答' : '質問'
    this.d.show({
      layout: hubTaskLayout(),
      positionRequired: true,
      images: {},
      text: {
        main: this.pages[this.index]!,
        footer: title + '　' + pageMarker(this.index, this.pages.length) + '　2回タップ 閉じる',
        status: next ? 'タップ 次へ　上 再入力' : hints[this.phase],
      },
    })
  }
  input(g: Gesture) {
    if (g.kind === 'doubleClick') return this.close()
    if (this.lifetime.signal.aborted || performance.now() < this.readyAt) return
    if (this.phase === 'review') {
      if (g.kind === 'scrollUp') return void this.listen()
      if (g.kind !== 'click') return
      if (this.index + 1 < this.pages.length) {
        this.index++
        return this.draw()
      }
      void this.send()
    } else if (this.phase === 'answer' && (g.kind === 'scrollDown' || g.kind === 'scrollUp')) {
      this.index = Math.max(0, Math.min(this.pages.length - 1, this.index + (g.kind === 'scrollDown' ? 1 : -1)))
      this.draw()
    } else if (g.kind === 'click') {
      if (this.phase === 'listening') this.job?.finish()
      else if (this.phase === 'answer' || this.phase === 'error') void this.listen()
    }
  }
  async listen() {
    const d = this.d
    this.question = ''
    const record = activeStt(d.settings)
    if (!record || validateSttRecord(record).length || !d.valid())
      return this.display('error', 'スマホで音声認識とAIの設定を確認してください。')
    const problem = d.transport.preflight('actions')
    if (problem) return this.display('error', LLM_FAILURE_MESSAGE[problem])
    this.display('listening', 'グラスのマイクで質問してください。最大20秒です。')
    const job = new Dictation(d.settings, () => {
      this.job = undefined
      this.closing = d.stopMic().catch(() => false)
      this.display('closing', '音声入力を終了しています。')
    })
    this.job = job
    job.start((emit) => d.create(record, emit))
    void d
      .openMic()
      .catch(() => false)
      .then((ok) => {
        if (!ok && this.job === job) this.micFailed()
      })
    const result = await job.result
    if (!(await this.closing)) return this.close()
    if (this.lifetime.signal.aborted) return
    if ('error' in result) return this.display('error', result.error)
    const text = result.text.normalize('NFC').replace(/\s+/g, ' ').trim()
    if (readerText(text) !== text || containsCredential(text, d.settings) || link.test(text))
      return this.display('error', '表示できない文字やリンクを含む質問は送信できません。')
    this.question = text
    this.display('review', text)
  }
  private async send() {
    const d = this.d
    this.display('sending', 'AIに質問しています。')
    const timeout = AbortSignal.timeout(30000)
    const signal = AbortSignal.any([timeout, this.lifetime.signal])
    const check = () => {
      if (signal.aborted || !d.valid()) throw new Error()
    }
    let failure = '利用回数を記録できませんでした。'
    try {
      check()
      const problem = d.transport.preflight('actions')
      if (problem) return this.display('error', LLM_FAILURE_MESSAGE[problem])
      const receipt: Receipt = {}
      const slot = await abortable(
        takeDailyCall(d.db, d.now, () => d.settings.caps.dailyCalls, signal, {
          receipt,
          validate: check,
          historySources: async () => !(await d.db.deletion.get('all')),
        }),
        signal,
      )
      if (!slot.ok) return this.display('error', LLM_FAILURE_MESSAGE.cap)
      check()
      failure = '回答を表示できませんでした。'
      const raw = await abortable(
        d.transport.complete(
          {
            kind: 'action',
            use: 'actions',
            singleAttempt: 'recap',
            maxTokens: 4096,
            receipt,
            system:
              '質問に日本語で簡潔に回答してください。リンクや装飾は不要です。不明なことは不明と明示してください。',
            user: this.question,
          },
          signal,
        ),
        signal,
      )
      check()
      if (raw.length > 4096) throw new Error()
      const answer = webAnswerText(raw, []).trim()
      const visible = readerText(answer)
      if (link.test(visible) || containsCredential(visible, d.settings)) throw new Error()
      if (!answer || containsCredential(raw, d.settings) || containsCredential(answer, d.settings)) throw new Error()
      this.display('answer', visible)
    } catch (e) {
      this.display(
        'error',
        timeout.aborted
          ? LLM_FAILURE_MESSAGE.timeout
          : !d.valid()
            ? '設定を確認してください。'
            : e instanceof LlmError
              ? LLM_FAILURE_MESSAGE[e.reason]
              : failure,
      )
    }
  }
}
