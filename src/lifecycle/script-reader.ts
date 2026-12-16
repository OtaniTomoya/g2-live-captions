import { liveQuery } from 'dexie'
import type { Settings } from '../config'
import type { AppDB } from '../db'
import type { Frame } from '../glasses/frame'
import type { Gesture } from '../glasses/input'
import { pagedLayout } from '../glasses/layout'
import { SCRIPT as S } from '../glasses/strings'
import { pageMarker, unsafeTranscript } from '../glasses/text'
import { scriptProblem, scriptSnapshot } from '../script'
import { workerJob } from '../worker-job'

export class ScriptReader {
  readonly sessionId = undefined
  private sub?: { unsubscribe(): void }
  private timeout?: ReturnType<typeof setTimeout>
  private delivery?: ReturnType<typeof setInterval>
  private disposed = false
  private job = new AbortController()
  private pages: string[] = []
  private body = ''
  private page = 0
  private paused = false
  private message = S.loading
  constructor(
    private db: AppDB,
    private show: (frame: Frame) => void,
    private exit: () => void,
    private settings: () => Settings,
    private delivered: () => boolean,
  ) {}
  open(revision?: string) {
    this.timeout = setTimeout(() => this.fail(), 15000)
    this.draw()
    this.sub = liveQuery(() => scriptSnapshot(this.db).catch(() => null)).subscribe({
      next: (s) => {
        if (this.disposed) return
        if (!s) return this.fail()
        if (revision === undefined) {
          if (!s.body) return this.fail(S.empty)
          if (!s.revision) return this.fail()
          revision = s.revision
        }
        if (s.revision !== revision || !s.body) return this.exit()
        if (this.job.signal.aborted) return
        if (this.body === s.body) return
        if (this.body) return this.exit()
        this.body = s.body
        void this.prepare(revision)
      },
      error: () => this.fail(),
    })
  }
  private async prepare(revision: string) {
    const { signal } = this.job
    try {
      if (scriptProblem(this.body) || unsafeTranscript(this.body, this.settings())) return this.fail()
      const pages = await workerJob<string[]>(
        () => new Worker(new URL('../script-worker.ts', import.meta.url), { type: 'module' }),
        this.body,
        signal,
      )
      if (signal.aborted) return
      if (!Array.isArray(pages) || !pages.length) return this.fail()
      const latest = await scriptSnapshot(this.db)
      if (signal.aborted) return
      if (latest.revision !== revision || latest.body !== this.body) return this.exit()
      clearTimeout(this.timeout)
      this.pages = pages
      this.message = ''
      this.settingsChanged()
    } catch {
      this.fail()
    }
  }
  settingsChanged() {
    if (
      this.body &&
      (unsafeTranscript(this.body, this.settings()) || unsafeTranscript(this.pages.join('\n'), this.settings()))
    )
      return this.fail()
    this.draw()
  }
  private fail(message = S.error) {
    if (this.job.signal.aborted) return
    clearTimeout(this.timeout)
    this.job.abort()
    this.body = ''
    this.pages = []
    this.message = message
    this.draw()
    // Wait only for the empty-script instructions. Release even if the bridge stops acknowledging.
    if (message !== S.empty || this.delivered()) {
      this.timeout = setTimeout(this.exit, 3000)
      return
    }
    this.timeout = setTimeout(this.exit, 15000)
    this.delivery = setInterval(() => {
      if (this.disposed || !this.delivered()) return
      clearInterval(this.delivery)
      clearTimeout(this.timeout)
      this.timeout = setTimeout(this.exit, 3000)
    }, 100)
  }
  dispose() {
    this.disposed = true
    clearInterval(this.delivery)
    clearTimeout(this.timeout)
    this.job.abort()
    this.sub?.unsubscribe()
    this.pages = []
    this.body = ''
  }
  input(g: Gesture) {
    if (g.kind === 'longPress' || (g.kind === 'doubleClick' && this.settings().scriptDoubleExit)) return this.exit()
    if (this.message) return
    if (g.kind === 'click') this.paused = !this.paused
    else if (!this.paused && (g.kind === 'scrollUp' || g.kind === 'scrollDown'))
      this.page = Math.max(0, Math.min(this.pages.length - 1, this.page + (g.kind === 'scrollUp' ? -1 : 1)))
    this.draw()
  }
  draw() {
    const main = this.message || (this.paused && this.settings().scriptHidePaused ? S.paused : this.pages[this.page]!)
    const footer = this.message
      ? S.exit
      : [
          this.paused ? S.paused : S.reading,
          pageMarker(this.page, this.pages.length),
          this.paused ? S.resume : S.pause,
          S.exit,
        ].join(' ')
    this.show({ layout: pagedLayout('reader'), text: { main, footer }, images: {} })
  }
}
