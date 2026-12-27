import { liveQuery } from 'dexie'
import type { Frame } from '../glasses/frame'
import type { Gesture } from '../glasses/input'
import { hubTaskLayout } from '../glasses/layout'
import { RingInput } from '../glasses/ring-input'
import { pageMarker, webAnswerText } from '../glasses/text'
import type { LiveAnswer } from '../live-question'
import { readerPages, readerText } from './reader'

interface Options {
  show: (f: Frame) => void
  ready: (ms: number) => boolean
  valid: () => boolean
  close: () => void
  safe: (s: string) => boolean
  save: (s: string, signal: AbortSignal) => Promise<'saved' | 'retry' | 'pending'>
  persisted: boolean
  ask?: (s: string, signal: AbortSignal) => Promise<LiveAnswer>
}
type Phase = 'edit' | 'review' | 'note' | 'ask' | 'busy' | 'result'
export class SessionRing {
  private life = new AbortController()
  private editor: RingInput
  private phase: Phase = 'edit'
  private pages: string[] = []
  private page = 0
  private draft = ''
  private entered = false
  private unwatch?: () => void
  private notice = ''
  warning(text: string) {
    if (this.notice === text) return
    this.notice = text
    this.draw()
  }
  private show(frame: Frame) {
    if (!this.active()) return
    this.d.show(
      this.notice ? { ...frame, text: { ...frame.text, footer: this.notice + '　' + frame.text.footer } } : frame,
    )
  }
  constructor(private d: Options) {
    this.editor = new RingInput({
      ...d,
      show: (f) => this.show(f),
      review: (s) => {
        if (!s || !this.d.safe(s)) return this.d.close()
        this.draft = s
        this.display('review', s)
      },
    })
  }
  dispose() {
    this.life.abort()
    this.unwatch?.()
    this.editor.dispose()
  }
  release() {
    if (this.active() && this.phase === 'edit') this.editor.release()
  }
  private active() {
    if (this.life.signal.aborted) return false
    if (this.d.valid()) return true
    this.d.close()
    return false
  }
  private display(phase: Phase, text: string) {
    this.phase = phase
    this.pages = readerPages(text)
    this.page = 0
    this.draw()
  }
  draw() {
    if (!this.active()) return
    if (this.phase === 'edit') return this.editor.draw()
    const more = this.page + 1 < this.pages.length
    const status = {
      review: more ? 'タップ 次へ　上 編集' : this.d.ask ? 'タップ メモ　下 質問　上 編集' : 'タップ メモ　上 編集',
      note: 'タップ 確定　上 戻る',
      ask: 'タップ 送信　上 戻る',
      busy: '処理中',
      result: more ? 'タップ 次へ' : 'タップ 閉じる',
    }[this.phase]
    this.show({
      layout: hubTaskLayout(),
      positionRequired: true,
      images: {},
      text: {
        main: this.pages[this.page]!,
        footer: '文字入力　' + pageMarker(this.page, this.pages.length) + '　2回タップ 閉じる',
        status,
      },
    })
  }
  input(g: Gesture) {
    if (!this.active()) return
    if (this.phase === 'edit') {
      if (!this.entered && g.kind !== 'doubleClick') {
        if (!this.d.ready(500)) return
        this.entered = true
      }
      return this.editor.input(g)
    }
    if (g.kind === 'doubleClick') return this.d.close()
    if (!this.d.ready(700) || this.phase === 'busy') return
    if (this.phase === 'review' && g.kind === 'scrollUp') {
      this.entered = false
      this.phase = 'edit'
      return this.draw()
    }
    if (this.phase === 'review' || this.phase === 'result') {
      if (this.page + 1 < this.pages.length) {
        if (g.kind === 'click') {
          this.page++
          this.draw()
        }
        return
      }
      if (this.phase === 'result') {
        if (g.kind === 'click') this.d.close()
        return
      }
      if (g.kind === 'scrollDown' && this.d.ask)
        return this.display('ask', '質問と関連する記録をAIに送信します。設定に応じてウェブ検索も行います。')
      if (g.kind === 'click')
        return this.display(
          'note',
          this.d.persisted ? 'この会話にメモを保存します。' : '会話中だけのメモです。終了時に消えます。',
        )
      return
    }
    if (g.kind === 'scrollUp') return this.display('review', this.draft)
    if (g.kind === 'click') void this.submit(this.phase)
  }
  private awaitingRetry = false
  noteSaved() {
    if (!this.awaitingRetry) return
    this.awaitingRetry = false
    this.display('result', 'メモを追加しました。')
  }
  private async submit(kind: 'ask' | 'note') {
    if (!this.d.safe(this.draft)) return this.d.close()
    this.display('busy', kind === 'note' ? 'メモを追加中' : '回答を待っています')
    try {
      if (kind === 'note') {
        const result = await this.d.save(this.draft, this.life.signal)
        this.awaitingRetry = result === 'retry'
        if (this.active())
          this.display(
            'result',
            result === 'saved'
              ? 'メモを追加しました。'
              : result === 'retry'
                ? 'メモは未保存です。保存を再試行します。'
                : '前のメモが未保存のため追加できません。',
          )
        return
      }
      const reply = await this.d.ask!(this.draft, this.life.signal)
      if (!this.active()) return
      const show = () => {
        if (!this.active()) return
        const answer = reply.answer?.map((a) => a.text).join('\n')
        const body = answer ? webAnswerText(answer, reply.web?.sources ?? []) : reply.message
        const visible = readerText(
          [reply.web?.mark, reply.incomplete ? '一部の記録のみ' : '', body].filter(Boolean).join('\n'),
        )
        this.display('result', body && this.d.safe(visible) ? visible : '回答を表示できません。')
      }
      if (!reply.valid) return show()
      let shown = false
      const sub = liveQuery(async () => reply.valid!().catch(() => false)).subscribe({
        next: (ok) => {
          if (!ok) this.d.close()
          else if (!shown) {
            shown = true
            show()
          }
        },
        error: () => this.d.close(),
      })
      this.unwatch = () => sub.unsubscribe()
    } catch {
      if (this.active())
        this.display('result', kind === 'note' ? 'メモを追加できませんでした。' : '質問に失敗しました。')
    }
  }
}
