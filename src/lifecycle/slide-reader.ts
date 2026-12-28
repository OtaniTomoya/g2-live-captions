import type { Settings } from '../config'
import type { Frame } from '../glasses/frame'
import type { Gesture } from '../glasses/input'
import { pagedLayout } from '../glasses/layout'
import { readerPages } from '../glasses/reader-text'
import { pageMarker, readerBody, unsafeTranscript, withoutWebLinks } from '../glasses/text'
import type { SlideSession, SlideView } from '../slide-session'
import { fmtClock } from '../ui/format'

export interface SlideViewer {
  update(view: SlideView): void
  failed(uncertain: boolean): void
  close(): void
}
export type MoveSlide = SlideSession['move']
export class SlideReader {
  readonly sessionId = undefined
  private page = 0
  private pages: string[] = []
  private timer: ReturnType<typeof setInterval>
  private delay: ReturnType<typeof setTimeout> | undefined
  private disposed = false
  private view: SlideView | undefined
  private failure = ''
  constructor(
    initial: SlideView,
    private show: (frame: Frame) => void,
    private exit: () => void,
    private settings: () => Settings,
    private delivered: () => boolean,
    private move: MoveSlide,
    private detached: () => void,
  ) {
    this.timer = setInterval(() => this.draw(), 1000)
    this.update(initial)
  }
  update(next: SlideView) {
    if (this.disposed || this.failure) return
    if (next.slide.page !== this.view?.slide.page || next.slide.notes !== this.view.slide.notes) {
      this.page = 0
      const plain = withoutWebLinks(readerBody(next.slide.notes), [])
      const pages = readerPages(plain || 'ノートなし')
      this.pages = [next.slide.notes, plain, pages.join('\n')].some((s) => unsafeTranscript(s, this.settings()))
        ? ['非表示']
        : pages
    }
    this.view = next
    this.draw()
  }
  failed(uncertain: boolean) {
    if (this.disposed || this.failure) return
    this.view = undefined
    this.pages = []
    this.failure = uncertain ? '操作結果は不明です。PCを確認' : '接続終了。スマホで再接続'
    clearInterval(this.timer)
    this.delay = setTimeout(this.exit, 3500)
    this.draw()
  }
  input(g: Gesture) {
    if (this.disposed) return
    if (g.kind === 'longPress') return this.exit()
    if (!this.view || this.view.busy || !this.delivered()) return
    if (g.kind === 'click' || g.kind === 'doubleClick') {
      this.page = (this.page + (g.kind === 'click' ? 1 : -1) + this.pages.length) % this.pages.length
      this.draw()
      return
    }
    const { page, total, revision } = this.view.slide
    if (g.kind === 'scrollDown' && page < total) this.move(1, revision)
    if (g.kind === 'scrollUp' && page > 1) this.move(-1, revision)
  }
  draw() {
    if (this.disposed) return
    const view = this.view
    const main = this.failure || this.pages[this.page] || '非表示'
    const footer = view
      ? [
          pageMarker(view.slide.page - 1, view.slide.total),
          this.pages.length > 1 ? 'ノート ' + pageMarker(this.page, this.pages.length) : '',
          view.busy ? '送信中' : '',
        ]
          .filter(Boolean)
          .join(' ')
      : '終了'
    const status = view ? fmtClock(performance.now() - view.started) : ''
    this.show({ layout: pagedLayout('reader'), text: { main, footer, status }, images: {} })
  }
  settingsChanged() {
    this.exit()
  }
  dispose() {
    if (this.disposed) return
    this.disposed = true
    clearInterval(this.timer)
    clearTimeout(this.delay)
    this.view = undefined
    this.pages = []
    this.detached()
  }
}
