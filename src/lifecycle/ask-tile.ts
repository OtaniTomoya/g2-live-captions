import { agentIssue, agentTypes } from '../agent'
import type { Choice } from '../approval'
import type { Recognition } from '../config'
import { containsCredential, recognition, type Settings, speechIssues } from '../config'
import { type AppDB, type Receipt, takeDailyCall } from '../db'
import { Dictation } from '../dictation'
import { agentBitmap } from '../glasses/aperture'
import type { Frame } from '../glasses/frame'
import type { Gesture } from '../glasses/input'
import { agentLayout, hubTaskLayout } from '../glasses/layout'
import { RingInput } from '../glasses/ring-input'
import { pageMarker, webAnswerText } from '../glasses/text'
import { LLM_FAILURE_MESSAGE } from '../llm/check'
import { abortable, LlmError, type LlmTransport } from '../llm/client'
import { lensGuide, manualQuestion } from '../manual'
import { type Correction, previewCorrection, saveCorrection, watchCorrection } from '../memory-correction'
import type { PcmFrame, SttEngine, SttEvent } from '../stt/types'
import { COMMAND_SUCCESS, commandError, sendCommand } from '../terminal'
import { type Thread, threads, usable, validTitle } from '../threads'
import { agentLabel, agentPages, agentLink as link } from './agent-reader'
import { readerPages, readerText } from './reader'

interface Options {
  terminal: boolean
  askAgentId: string | null
  ready: (ms: number) => boolean
  settings: Settings
  valid: () => boolean
  db: AppDB
  now: () => number
  transport: LlmTransport
  create: (record: Recognition, emit: (e: SttEvent) => void) => SttEngine
  openMic: () => Promise<boolean>
  stopMic: () => Promise<boolean>
  show: (frame: Frame) => void
  closed: () => void
}

export function safeRingText(s: string, settings: Settings) {
  return (
    !containsCredential(s, settings) &&
    !containsCredential(s.replace(/\s/g, ''), settings) &&
    !link.test(s) &&
    readerText(s) === s
  )
}
const hints = {
  approval: 'タップ 今回だけ許可　上下 拒否',
  threads: '上下 選択　タップ 決定',
  choose: 'タップ 音声　下 文字入力',
  working: '処理中',
  confirm: 'タップ 保存　上 取消',
  saved: 'タップ 次の質問',
  listening: 'タップ 停止　長押し 文字入力',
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
  private replies: ReturnType<typeof agentPages> = []
  private pages = ['']
  private index = 0
  private readyAt = 0
  private plan?: Correction
  private unwatch?: () => void
  private question = ''
  private closing = Promise.resolve(true)

  private editor: RingInput | undefined
  private typing = false
  private reviewingText = false
  private entered = false
  constructor(private readonly d: Options) {}
  get editing() {
    return !!this.editor && !this.reviewingText
  }
  release() {
    if (this.editing) this.editor?.release()
  }
  type() {
    this.typing = true
    this.job?.cancel()
    void this.closing.then((ok) => {
      if (this.lifetime.signal.aborted) return
      if (!ok || !this.d.valid()) return this.close()
      this.entered = false
      this.reviewingText = false
      this.question = ''
      this.editor ??= new RingInput({
        ready: this.d.ready,
        show: this.d.show,
        close: () => this.close(),
        safe: (s) => safeRingText(s, this.d.settings),
        review: (text) => {
          if (
            !text ||
            !this.d.valid() ||
            readerText(text) !== text ||
            containsCredential(text, this.d.settings) ||
            link.test(text)
          )
            return this.close()
          this.reviewingText = true
          this.question = text
          if (this.d.terminal) return this.reviewCommand(text)
          this.display('review', text)
        },
      })
      this.readyAt = performance.now() + 700
      this.editor.draw()
    })
  }
  private reviewTimer: ReturnType<typeof setTimeout> | undefined
  private threadTap: ReturnType<typeof setTimeout> | undefined
  private reviewUntil = 0
  private clearReview() {
    clearTimeout(this.threadTap)
    this.threadTap = undefined
    if (this.reviewTimer !== undefined) clearTimeout(this.reviewTimer)
    this.reviewTimer = undefined
  }
  private destination() {
    const s = this.d.settings
    const row = s.agents.find((a) => a.id === (this.d.askAgentId ?? s.defaultAgentId))
    if (
      !row ||
      agentIssue(row, s) ||
      !safeRingText(row.label, s) ||
      agentLabel(row.label, s) !== row.label.trim().replace(/\s+/g, ' ') ||
      !row.label.trim()
    )
      return
    const name = '接続 ' + (s.agents.indexOf(row) + 1) + ' ' + agentTypes[row.kind] + ' ' + row.label
    if (!safeRingText(name, s)) return
    return { row, name }
  }
  private supportsReview() {
    const row = this.destination()?.row
    return (
      row?.kind === 'hermes' ||
      (row?.kind === 'openclaw' && !!row.device && !!row.model && !this.d.settings.privateMode)
    )
  }
  private runs = false
  private decide: ((choice: Choice | 'expired') => void) | undefined
  get approving() {
    return this.phase === 'approval'
  }
  private askOperation(name: string, text: string, until: number, signal: AbortSignal) {
    return new Promise<Choice | 'expired'>((resolve) => {
      const remaining = until - performance.now()
      if (remaining <= 0 || signal.aborted || !this.d.valid()) return resolve('expired')
      const expire = () => this.decide?.('expired')
      const timer = setTimeout(expire, remaining)
      this.decide = (choice) => {
        clearTimeout(timer)
        this.clearReview()
        signal.removeEventListener('abort', expire)
        this.decide = undefined
        if (!signal.aborted) this.display('sending', '確認中です。')
        resolve(performance.now() >= until || !this.d.valid() ? 'expired' : choice)
      }
      signal.addEventListener('abort', expire, { once: true })
      this.display('approval', name + '\n' + text)
    })
  }
  private thread: Thread | undefined
  private choices: { label: string; choose: () => void }[] = []
  private cursor = 0
  private naming = false
  private threadName(t: Thread) {
    const s = this.d.settings
    if (t.alteredTitle) return undefined
    const value = t.title + '\nID ' + t.id
    return safeRingText(t.title, s) &&
      safeRingText(t.id, s) &&
      agentLabel(t.title, s) === t.title &&
      agentLabel(t.id, s) === t.id
      ? value
      : undefined
  }
  private menu() {
    this.choices = [
      { label: '入力方法に戻る', choose: () => this.terminal() },
      {
        label: '単発に戻る',
        choose: () => {
          this.thread = undefined
          this.terminal()
        },
      },
      {
        label: '新規作成　英字で名前を入力',
        choose: () => {
          this.naming = true
          this.type()
        },
      },
      { label: '一覧を取得', choose: () => void this.query({ offset: 0 }) },
    ]
    this.pick(0)
  }
  private pick(i: number) {
    this.cursor = (i + this.choices.length) % this.choices.length
    this.display(
      'threads',
      'スレッド　' + (this.cursor + 1) + '/' + this.choices.length + '\n' + this.choices[this.cursor]!.label,
    )
  }
  private async query(q: { offset: number } | { title: string }) {
    const target = this.destination()
    if (!target || !this.d.valid() || this.runs) return this.close()
    this.display('working', 'スレッドを確認しています。')
    const result = await threads(this.d.settings, target.row, q, this.lifetime.signal)
    if (this.lifetime.signal.aborted) return
    if (!this.d.valid()) return this.close()
    if ('error' in result) return this.display('error', result.error)
    if ('selected' in result) {
      if (!this.threadName(result.selected)) return this.display('error', '作成結果をスマホで確認してください。')
      this.thread = result.selected
      return this.terminal()
    }
    const offset = 'offset' in q ? q.offset : 0
    this.choices = []
    for (const item of result.threads) {
      const name = this.threadName(item)
      if (name)
        this.choices.push({
          label: name,
          choose: () => {
            this.thread = item
            this.terminal()
          },
        })
    }
    if (this.choices.length !== result.threads.length || !this.choices.length)
      this.choices.push({
        label: '表示できない項目または一覧の末尾です。スマホで確認してください。',
        choose: () => this.menu(),
      })
    if (result.next) this.choices.push({ label: '次の一覧', choose: () => void this.query({ offset: offset + 20 }) })
    if (offset) this.choices.push({ label: '前の一覧', choose: () => void this.query({ offset: offset - 20 }) })
    this.choices.push({ label: '選択をやめる', choose: () => this.menu() })
    this.pick(0)
  }

  terminal() {
    this.naming = false
    this.choices = []

    const destination = this.destination()
    if (!destination)
      return this.display(
        'error',
        this.d.askAgentId
          ? 'スマホで質問の送信先と表示名を確認してください。'
          : 'スマホで既定の接続先と表示名を確認してください。',
      )
    this.display(
      'choose',
      destination.name +
        (this.thread
          ? '\nスレッド　' +
            this.threadName(this.thread) +
            '\n長押しで変更。履歴を使用し接続先に保存。生成上限は接続先で設定。操作承認なし。'
          : !this.runs && usable(this.d.settings, destination.row)
            ? '\n長押しでスレッド。'
            : '') +
        (!this.thread && this.supportsReview()
          ? this.runs
            ? '\n操作承認あり。上で通常に戻る。生成の上限は接続先で設定します。'
            : '\n通常送信。上で操作承認に切替。'
          : '') +
        '\n指示を送ると操作が実行され、料金がかかる場合があります。受信を止めても操作は続く場合があります。',
    )
  }
  private reviewCommand(text: string) {
    const destination = this.destination()
    this.clearReview()
    if (
      !destination ||
      /\s{2}|[\r\n]/u.test(text) ||
      commandError(text, this.d.settings) ||
      !safeRingText(text, this.d.settings)
    )
      return this.display('error', '表示できない指示です。スマホで確認してください。')
    this.question = text
    this.reviewUntil = performance.now() + 60000
    this.reviewTimer = setTimeout(() => {
      this.clearReview()
      this.question = ''
      this.display('error', '時間切れです。送信しませんでした。')
    }, 60000)
    if (this.naming) {
      if (!validTitle(text, this.d.settings) || agentLabel(text, this.d.settings) !== text) {
        this.clearReview()
        return this.display('error', '名前は表示できる80文字以内にしてください。')
      }
      return this.display('review', destination.name + '\n接続先にスレッドを作成します。\n名前　' + text)
    }
    if (this.d.askAgentId && manualQuestion(text) !== null)
      return this.display('review', '端末内で使い方を確認します。\n' + text)
    this.display(
      'review',
      destination.name +
        (this.thread ? '\nスレッド　' + this.threadName(this.thread) : '') +
        (this.runs ? ' 操作承認あり' : '') +
        '\n指示\n' +
        text,
    )
  }
  private async dispatch() {
    this.clearReview()
    const d = this.d
    const target = this.destination()
    const body = this.question
    this.question = ''
    if (!target || !d.valid() || performance.now() >= this.reviewUntil)
      return this.display('error', '送信しませんでした。')
    if (this.naming) {
      this.editor?.dispose()
      this.editor = undefined
      this.typing = false
      this.reviewingText = false
      this.naming = false
      return this.query({ title: body })
    }
    const local = d.askAgentId ? manualQuestion(body) : null
    if (local !== null) return this.display('answer', lensGuide(local))
    this.display('sending', '送信中です。閉じても操作は続く場合があります。')
    let last = 0
    let raw = ''
    const message = await sendCommand(
      d.db,
      d.settings,
      target.row,
      body,
      this.lifetime.signal,
      d.valid,
      (value) => {
        raw = value
        if (performance.now() - last < 500) return
        if (this.phase !== 'sending' || this.lifetime.signal.aborted || !d.valid()) return
        const answer = agentPages(d.settings, target.row.id, value, 'lens')
        if (!answer.length) return
        last = performance.now()
        this.replies = answer
        this.pages = answer.map((p) => p.main)
        this.index = this.pages.length - 1
        this.draw()
      },
      fetch,
      d.now,
      this.runs
        ? {
            safe: (s) => safeRingText(s, d.settings),
            ask: (text, until, signal) => this.askOperation(target.name, text, until, signal),
          }
        : undefined,
      this.thread,
    )
    if (this.lifetime.signal.aborted) return
    if (!d.valid()) return this.close()
    const answer = agentPages(d.settings, target.row.id, raw, 'lens')
    if (message !== COMMAND_SUCCESS || !answer.length)
      return this.display(
        'error',
        message === COMMAND_SUCCESS ? '回答を表示できません。実行結果を確認してください。' : message,
      )
    this.replies = answer
    this.phase = 'answer'
    this.pages = answer.map((p) => p.main)
    this.index = 0
    this.draw()
  }

  private nextQuestion() {
    if (this.d.terminal) {
      this.editor?.dispose()
      this.editor = undefined
      this.runs = false
      this.typing = false
      this.reviewingText = false
      return this.terminal()
    }
    if (!this.typing) return void this.listen()
    this.editor?.dispose()
    this.editor = undefined
    this.type()
  }
  push(frame: PcmFrame) {
    this.job?.push(frame)
  }
  micFailed() {
    this.job?.cancel('グラスのマイクを確認してください。')
  }
  close() {
    if (this.lifetime.signal.aborted) return
    this.clearReview()
    this.unwatch?.()
    this.editor?.dispose()
    this.lifetime.abort()
    this.job?.cancel()
    void this.closing.then(this.d.closed)
  }
  private display(phase: keyof typeof hints, text: string) {
    if (this.lifetime.signal.aborted) return
    this.replies = []
    this.phase = phase
    this.pages = readerPages(text)
    this.index = 0
    this.draw()
  }
  draw() {
    if (this.lifetime.signal.aborted) return
    if (this.editing) return this.editor?.draw()
    this.readyAt = performance.now() + 700
    const next = (this.phase === 'review' || this.phase === 'confirm') && this.index + 1 < this.pages.length
    const title = this.approving
      ? '操作承認'
      : this.d.terminal
        ? '指示'
        : this.phase === 'confirm' || this.phase === 'saved'
          ? '記憶'
          : this.phase === 'answer'
            ? '回答'
            : '質問'
    const reply = this.replies[this.index]
    this.d.show({
      layout: reply ? agentLayout('start') : hubTaskLayout(),
      positionRequired: true,
      images: reply ? { icon: agentBitmap } : {},
      text: {
        main: this.pages[this.index]!,
        footer:
          reply?.footer ??
          title +
            '　' +
            pageMarker(this.index, this.pages.length) +
            (this.approving ? '　2回タップ 拒否' : '　2回タップ 閉じる'),
        status:
          this.approving && this.index + 1 < this.pages.length
            ? 'タップ 次へ　上下 拒否'
            : (this.phase === 'choose' || this.phase === 'threads') && this.index + 1 < this.pages.length
              ? 'タップ 次へ'
              : this.d.terminal && this.phase === 'review'
                ? next
                  ? 'タップ 次へ　上 再入力'
                  : this.naming
                    ? 'タップ 作成　上 再入力'
                    : this.d.askAgentId && manualQuestion(this.question) !== null
                      ? 'タップ 使い方　上 再入力'
                      : 'タップ 送信　上 再入力'
                : this.d.terminal && this.phase === 'answer'
                  ? '上下 読む　タップ 次の指示'
                  : this.d.terminal && this.phase === 'error'
                    ? 'タップ 戻る'
                    : this.d.terminal && this.phase === 'sending'
                      ? '受信中　閉じても実行継続'
                      : this.phase === 'confirm' && next
                        ? 'タップ 次へ　上 取消'
                        : this.phase === 'review' && !next && manualQuestion(this.question) !== null
                          ? 'タップ 使い方　上 再入力'
                          : this.phase === 'review' && !next && !this.d.settings.privateMode
                            ? 'タップ 送信　上 再入力　下 記憶'
                            : next
                              ? 'タップ 次へ　上 再入力'
                              : hints[this.phase],
      },
    })
  }
  input(g: Gesture) {
    if (this.lifetime.signal.aborted) return
    if (this.editing) {
      if (!this.entered && g.kind !== 'doubleClick') {
        if (performance.now() < this.readyAt || !this.d.ready(500)) return
        this.entered = true
      }
      return this.editor?.input(g)
    }
    if (this.approving) {
      if (g.kind === 'scrollUp' || g.kind === 'scrollDown' || g.kind === 'doubleClick') return this.decide?.('deny')
      if (g.kind !== 'click' || performance.now() < this.readyAt || !this.d.ready(700)) return
      if (this.index + 1 < this.pages.length) {
        this.index++
        return this.draw()
      }
      // A double tap may be preceded by a click. Keep refusal live during that interval.
      if (this.reviewTimer !== undefined) return this.decide?.('deny')
      this.reviewTimer = setTimeout(
        () => this.decide?.(this.d.ready(700) && performance.now() >= this.readyAt ? 'once' : 'deny'),
        500,
      )
      return
    }
    if (g.kind === 'doubleClick') return this.close()
    if (this.recordingCommand && g.kind === 'click') return this.job?.finish()
    if (this.recordingCommand && g.kind === 'longPress') return this.type()
    if (this.lifetime.signal.aborted || performance.now() < this.readyAt) return
    if (this.phase === 'threads') {
      if (g.kind === 'scrollUp' || g.kind === 'scrollDown')
        return this.pick(this.cursor + (g.kind === 'scrollDown' ? 1 : -1))
      if (g.kind !== 'click') return
      if (this.index + 1 < this.pages.length) {
        this.index++
        return this.draw()
      }
      return this.choices[this.cursor]?.choose()
    }
    if (this.phase === 'choose') {
      if (g.kind === 'longPress' && !this.runs) {
        const target = this.destination()
        if (target && usable(this.d.settings, target.row)) return this.menu()
      }
      if (this.index + 1 < this.pages.length) {
        if (g.kind === 'click') {
          this.index++
          this.draw()
        }
        return
      }
      if (g.kind === 'scrollUp' && !this.thread && this.supportsReview()) {
        this.runs = !this.runs
        return this.terminal()
      }
      if (g.kind === 'click') void this.listen()
      if (g.kind === 'scrollDown') this.type()
      return
    }
    if (g.kind === 'longPress' && this.phase === 'listening') return this.type()
    if (this.phase === 'confirm' && this.plan) {
      if (g.kind === 'scrollUp') {
        this.unwatch?.()
        this.display('review', this.question)
      } else if (g.kind === 'click') {
        if (this.index + 1 < this.pages.length) {
          this.index++
          this.draw()
        } else void this.save(this.plan)
      }
      return
    }
    if (this.phase === 'review') {
      if (this.d.terminal) {
        if (g.kind === 'scrollUp') {
          this.clearReview()
          return this.typing ? this.type() : void this.listen()
        }
        if (g.kind !== 'click') return
        if (this.index + 1 < this.pages.length) {
          this.index++
          return this.draw()
        }
        if (this.naming || this.thread) {
          if (this.threadTap !== undefined) return this.close()
          this.threadTap = setTimeout(() => {
            this.threadTap = undefined
            if (!this.d.ready(700) || performance.now() < this.readyAt) return this.close()
            void this.dispatch()
          }, 500)
          return
        }
        return void this.dispatch()
      }
      const local = manualQuestion(this.question)
      if (
        local === null &&
        g.kind === 'scrollDown' &&
        this.index + 1 === this.pages.length &&
        !this.d.settings.privateMode
      )
        return void this.preview()
      if (g.kind === 'scrollUp') return this.typing ? this.type() : void this.listen()
      if (g.kind !== 'click') return
      if (this.index + 1 < this.pages.length) {
        this.index++
        return this.draw()
      }
      if (local !== null) return this.display('answer', lensGuide(local))
      void this.send()
    } else if (this.phase === 'answer' && (g.kind === 'scrollDown' || g.kind === 'scrollUp')) {
      this.index = Math.max(0, Math.min(this.pages.length - 1, this.index + (g.kind === 'scrollDown' ? 1 : -1)))
      this.draw()
    } else if (g.kind === 'click') {
      if (this.phase === 'listening') this.job?.finish()
      else if (this.phase === 'answer' || this.phase === 'saved' || this.phase === 'error') this.nextQuestion()
    }
  }
  get recordingCommand() {
    return this.d.terminal && this.phase === 'listening' && !!this.job
  }
  private previewCommand(text: string) {
    if (!this.recordingCommand || this.typing || this.lifetime.signal.aborted) return
    if (!this.d.valid()) return this.close()
    const excerpt = Array.from(text).slice(-60).join('').trim()
    const visible =
      excerpt &&
      agentLabel(text, this.d.settings) === text &&
      agentLabel(excerpt, this.d.settings) === excerpt &&
      !commandError(text, this.d.settings) &&
      safeRingText(text, this.d.settings) &&
      safeRingText(excerpt, this.d.settings)
    this.display('listening', visible ? '録音中　' + excerpt : '録音中です。タップで終了します。')
  }
  async listen() {
    const d = this.d
    this.question = ''
    const record = recognition(d.settings)
    if (!record || speechIssues(record).length || !d.valid())
      return this.display(
        'error',
        d.terminal ? '音声認識の設定を確認してください。' : 'スマホで音声認識とAIの設定を確認してください。',
      )
    const problem = d.terminal ? null : d.transport.preflight('actions')
    if (problem) return this.display('error', LLM_FAILURE_MESSAGE[problem])
    this.display(
      'listening',
      d.terminal
        ? 'グラスのマイクで指示を話してください。最大5分、2000文字です。音声認識に料金がかかる場合があります。'
        : 'グラスのマイクで質問してください。最大20秒です。操作の質問は「使い方」に続けて項目名を話します。',
    )
    const job = new Dictation(
      d.settings,
      () => {
        this.closing = d.stopMic().catch(() => false)
        this.display('closing', '音声入力を終了しています。')
      },
      false,
      d.terminal ? (text) => this.previewCommand(text) : undefined,
    )
    this.job = job
    job.start((emit) => d.create(record, emit))
    void d
      .openMic()
      .catch(() => false)
      .then((ok) => {
        if (!ok && this.job === job) this.micFailed()
      })
    const result = await job.result
    if (this.job === job) this.job = undefined
    if (!(await this.closing)) return this.close()
    if (this.lifetime.signal.aborted) return
    if (this.typing) return
    if ('error' in result) return this.display('error', result.error)
    if (d.terminal) return this.reviewCommand(result.text)
    const text = result.text
      .normalize(manualQuestion(result.text) === null ? 'NFC' : 'NFKC')
      .replace(/\s+/g, ' ')
      .trim()
    if (readerText(text) !== text || containsCredential(text, d.settings) || link.test(text))
      return this.display('error', '表示できない文字やリンクを含む質問は送信できません。')
    this.question = text
    this.display('review', text)
  }
  private async preview() {
    const d = this.d
    this.display('working', '記憶を確認しています。')
    try {
      const plan = await previewCorrection(d.db, d.settings, this.question)
      if (this.lifetime.signal.aborted) return
      const old = plan.before?.body ?? '新規'
      if (!d.valid() || readerText(old) !== old || link.test(old) || readerText(plan.title) !== plan.title)
        throw Error()
      this.plan = plan
      this.unwatch = watchCorrection(d.db, d.settings, plan, () => {
        this.unwatch?.()
        this.display('error', '記録が変わりました。もう一度確認してください。')
      })
      this.display(
        'confirm',
        [
          '項目　' + plan.title,
          '変更前　' + old,
          '保存内容　' + plan.body,
          '端末のノートに保存します。後で記憶を使うと関連する内容をAIに送る場合があります。',
        ].join('\n'),
      )
    } catch {
      this.display('error', '記憶を更新できません。スマホで内容と同名のノートを確認してください。')
    }
  }
  private async save(plan: Correction) {
    this.unwatch?.()
    this.display('working', '保存中です。')
    const d = this.d
    try {
      if ((await saveCorrection(d.db, d.settings, plan, () => !this.lifetime.signal.aborted && d.valid())) !== 'saved')
        throw Error()
      this.display('saved', '記憶を更新しました。')
    } catch {
      this.display('error', '保存できませんでした。スマホで記録を確認してください。')
    }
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
