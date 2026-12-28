import { liveQuery } from 'dexie'
import type { Settings } from '../config'
import type { AppDB } from '../db'
import type { Frame } from '../glasses/frame'
import type { Gesture } from '../glasses/input'
import { pagedLayout, roleInnerWidth } from '../glasses/layout'
import { readerPages } from '../glasses/reader-text'
import { READER as R } from '../glasses/strings'
import { captionText, fitLine, pageMarker, presentationText, unsafeTranscript } from '../glasses/text'
import { fmtDateTime } from '../ui/format'
import { type VaultNote, vaultMarkdown, vaultRows } from '../vault'

const layout = pagedLayout('reader')
const line = (value: string) => fitLine(value.replace(/\s+/gu, ' '), roleInnerWidth(layout, 'main'))

export class VaultReader {
  readonly sessionId = undefined
  private rows: VaultNote[] = []
  private at = 0
  private pages: string[] = []
  private page = 0
  private message: string = R.loading
  private subscription?: { unsubscribe(): void }
  private closed = false
  constructor(
    private db: AppDB,
    private settings: Settings,
    private show: (frame: Frame) => void,
    private exit: () => void,
  ) {}
  private hide = () => {
    if (globalThis.document?.hidden) this.exit()
  }
  open() {
    if (this.closed) return
    if (globalThis.document?.hidden) return this.exit()
    globalThis.document?.addEventListener('visibilitychange', this.hide)
    if (this.settings.privateMode) {
      this.message = 'プライベート中は開けません'
      return this.draw()
    }
    this.message = R.loading
    this.draw()
    const fail = () => {
      if (this.closed) return
      this.subscription?.unsubscribe()
      this.rows = []
      this.pages = []
      this.message = R.failed
      this.draw()
    }
    const owner = { settings: this.settings, active: () => !this.closed }
    this.subscription = liveQuery(() => vaultRows(this.db, owner).catch(() => null)).subscribe({
      error: fail,
      next: (rows) => {
        if (this.closed) return
        if (!rows) return fail()
        const old = this.rows[this.at]
        const index = rows.findIndex((row) => row.id === old?.id)
        const current = rows[index]
        if (!current || current.speech !== old?.speech || current.incomplete !== old.incomplete) this.pages = []
        this.at = Math.max(0, index)
        this.rows = rows
        this.message = rows.length ? '' : '保管庫にノートがありません'
        this.draw()
      },
    })
  }
  dispose() {
    this.closed = true
    globalThis.document?.removeEventListener('visibilitychange', this.hide)
    this.subscription?.unsubscribe()
    this.rows = []
    this.pages = []
  }
  settingsChanged() {
    if (!this.closed) this.exit()
  }
  input(g: Gesture) {
    if (this.closed) return
    if (g.kind === 'longPress') return this.exit()
    if (g.kind === 'doubleClick') {
      if (!this.pages.length) return this.exit()
      this.pages = []
      return this.draw()
    }
    if (this.message) {
      if (this.message === R.failed && g.kind === 'click') this.open()
      return
    }
    if (g.kind === 'click') {
      if (this.pages.length) return
      this.pages = readerPages(this.safeText(this.rows[this.at]!))
      this.page = 0
    } else {
      const step = g.kind === 'scrollUp' ? -1 : 1
      if (this.pages.length) this.page = Math.max(0, Math.min(this.pages.length - 1, this.page + step))
      else this.at = Math.max(0, Math.min(this.rows.length - 1, this.at + step))
    }
    this.draw()
  }
  private safeText(row: VaultNote) {
    if (!vaultMarkdown(row, this.settings) || unsafeTranscript(row.speech, this.settings)) return R.omitted
    const text = presentationText(captionText(row.speech))
    return unsafeTranscript(text, this.settings) ? R.omitted : text.trim() || R.omitted
  }
  draw() {
    if (this.closed) return
    let main = this.message,
      footer: string = R.back
    if (!main) {
      const row = this.rows[this.at]!
      const gap = row.incomplete ? R.gap + ' ' : ''
      if (this.pages.length) {
        main = this.pages[this.page]!
        footer = gap + pageMarker(this.page, this.pages.length) + ' ' + R.back
      } else {
        main = [
          '保管庫 ' + pageMarker(this.at, this.rows.length),
          line((row.source === 'markdown' ? '取込 ' + row.position + ' ' : '') + fmtDateTime(row.created)),
          line(gap + this.safeText(row)),
        ].join('\n')
        footer = R.choose
      }
    }
    this.show({
      layout,
      text: { main: unsafeTranscript(main, this.settings) ? R.omitted : main, footer: line(footer) },
      images: {},
    })
  }
}
