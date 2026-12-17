import type { AudienceQuestion } from '../audience'
import type { Settings } from '../config'
import type { Frame } from '../glasses/frame'
import type { Gesture } from '../glasses/input'
import { pagedLayout } from '../glasses/layout'
import { readerPages } from '../glasses/reader-text'
import { AUDIENCE as A } from '../glasses/strings'
import { pageMarker, readerBody, unsafeTranscript, withoutWebLinks } from '../glasses/text'

export interface AudienceView {
  questions: readonly AudienceQuestion[]
  state: 'ready' | 'busy' | 'stale' | 'closed' | 'failed'
}
export type AudienceAction = (action: 'answer' | 'close', id: string) => void
export interface AudienceViewer {
  update(value: AudienceView): void
  close(): void
}
export class AudienceReader {
  readonly sessionId = undefined
  private index = 0
  private page = 0
  private disposed = false
  private waiting = false
  private removed = false
  private exitTimer: ReturnType<typeof setTimeout> | undefined
  private deadline = 0
  private confirmation: ReturnType<typeof setTimeout> | undefined
  private cancel() {
    clearTimeout(this.confirmation)
    this.confirmation = undefined
  }
  constructor(
    private view: AudienceView,
    private show: (frame: Frame) => void,
    private exit: () => void,
    private settings: () => Settings,
    private delivered: () => boolean,
    private send: AudienceAction,
    private detached: () => void,
  ) {}
  update(next: AudienceView) {
    if (this.disposed) return
    if (this.view.state === 'closed') return
    if (next.state === 'closed') this.exitTimer = setTimeout(this.exit, 3500)
    const previous = this.view.questions[this.index]
    const at = next.questions.findIndex((q) => q.id === previous?.id)
    if (next.state !== 'ready') this.cancel()
    if (previous && at < 0) this.removed = true
    this.index = at < 0 ? 0 : at
    if (at < 0 || next.questions[at]?.text !== previous?.text) this.page = 0
    this.view = next
    this.waiting = false
    this.draw()
  }
  private pages() {
    const q = this.view.questions[this.index]
    if (!q) return [A.empty]
    const body = [q.name, q.text].filter(Boolean).join('\n')
    const visible = withoutWebLinks(readerBody(body), [])
    const pages = readerPages(visible)
    if (!visible || [body, visible, pages.join('\n')].some((s) => unsafeTranscript(s, this.settings()))) return []
    return pages
  }
  input(g: Gesture) {
    if (this.disposed) return
    if (g.kind === 'longPress') return this.exit()
    if (this.confirmation !== undefined && g.kind !== 'doubleClick') {
      this.cancel()
      return this.draw()
    }
    if (this.waiting || this.view.state === 'busy') return
    if (!this.delivered()) return this.draw()
    if (this.view.state === 'closed') return this.exit()
    if (this.view.state === 'stale') return
    if (this.confirmation !== undefined) {
      this.cancel()
      if (g.kind !== 'doubleClick' || performance.now() >= this.deadline) return this.draw()
      this.waiting = true
      this.draw()
      this.send('close', '')
      return
    }
    if (g.kind === 'doubleClick') {
      this.deadline = performance.now() + 5000
      this.confirmation = setTimeout(() => {
        this.cancel()
        this.draw()
      }, 5000)
      return this.draw()
    }
    if (this.removed) {
      this.removed = false
      return this.draw()
    }
    const q = this.view.questions[this.index]
    if (!q) return
    const pages = this.pages()
    if (g.kind === 'click') {
      if (!pages.length) return
      this.waiting = true
      this.draw()
      this.send('answer', q.id)
      return
    }
    if (g.kind === 'scrollDown') {
      if (this.page + 1 < pages.length) this.page++
      else if (this.index + 1 < this.view.questions.length) {
        this.index++
        this.page = 0
      }
    } else if (g.kind === 'scrollUp') {
      if (this.page > 0) this.page--
      else if (this.index > 0) {
        this.index--
        this.page = Math.max(0, this.pages().length - 1)
      }
    }
    this.draw()
  }
  settingsChanged() {
    this.draw()
  }
  draw() {
    if (this.disposed) return
    const { questions, state } = this.view
    const q = questions[this.index]
    const pages = this.pages()
    this.page = Math.min(this.page, Math.max(0, pages.length - 1))
    const prompt = this.confirmation !== undefined
    const main = prompt
      ? A.closing
      : state === 'closed'
        ? A.closed
        : state === 'stale'
          ? A.stale
          : this.removed
            ? A.removed
            : (pages[this.page] ?? A.hidden)
    const normal = q
      ? [
          pageMarker(this.index, questions.length),
          q.votes + A.votes,
          pages.length > 1 ? pageMarker(this.page, pages.length) : '',
          pages.length ? A.answer : '',
        ]
          .filter(Boolean)
          .join(' ')
      : A.open
    const footer = prompt
      ? A.confirm
      : this.waiting || state === 'busy'
        ? A.busy
        : state === 'closed'
          ? A.back
          : state === 'stale'
            ? A.refresh
            : this.removed
              ? A.next
              : state === 'failed'
                ? [
                    q ? pageMarker(this.index, questions.length) : '',
                    pages.length > 1 ? pageMarker(this.page, pages.length) : '',
                    A.failed,
                  ]
                    .filter(Boolean)
                    .join(' ')
                : normal
    this.show({ layout: pagedLayout('reader'), text: { main, footer }, images: {} })
  }
  dispose() {
    if (this.disposed) return
    this.cancel()
    clearTimeout(this.exitTimer)
    this.disposed = true
    this.view = { questions: [], state: 'closed' }
    this.detached()
  }
}
