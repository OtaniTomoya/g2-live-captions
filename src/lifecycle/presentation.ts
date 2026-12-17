import { liveQuery } from 'dexie'
import { activeStt, type Settings } from '../config'
import type { AppDB } from '../db'
import type { Frame } from '../glasses/frame'
import { pagedLayout } from '../glasses/layout'
import { pageMarker, unsafeTranscript } from '../glasses/text'
import { abortable } from '../llm/client'
import { type ScriptSnapshot, scriptProblem, scriptSnapshot } from '../script'
import { ReadingPosition, type VoiceScript } from '../voice-script'
import { workerJob } from '../worker-job'

import type { PresentationPreview } from './presentation-preview'
export const unavailable = '台本を確認できません。終了してから発表を開き直してください。'
export class Presentation {
  private sub?: { unsubscribe(): void }
  private timer?: ReturnType<typeof setTimeout>
  private peek: number | undefined
  private focus = false
  private cursor: ReadingPosition
  private origin: string
  invalid = false
  private constructor(
    private snapshot: ScriptSnapshot,
    script: VoiceScript,
    settings: Settings,
    private refresh: () => void,
  ) {
    this.cursor = new ReadingPosition(script)
    this.origin = settings.localSpeech ? 'local' : (activeStt(settings)?.endpoint.baseUrl ?? '')
  }
  static async prepare(db: AppDB, revision: string, settings: Settings, signal: AbortSignal, refresh: () => void) {
    const snapshot = await abortable(scriptSnapshot(db), signal)
    const { body } = snapshot
    if (!body || revision !== snapshot.revision || scriptProblem(body) || unsafeTranscript(body, settings))
      throw new Error(unavailable)
    const script = await workerJob<VoiceScript>(
      () => new Worker(new URL('../script-worker.ts', import.meta.url), { type: 'module' }),
      { voice: body },
      signal,
    )
    if (typeof script === 'string' || !script.rows.length) throw new Error(unavailable)
    const p = new Presentation(snapshot, script, settings, refresh)
    if (!p.safe(settings) || !p.same(await abortable(scriptSnapshot(db), signal))) throw new Error(unavailable)
    return p
  }
  private same(s: ScriptSnapshot | null) {
    return (
      s?.revision === this.snapshot.revision &&
      s?.generation === this.snapshot.generation &&
      s?.body === this.snapshot.body
    )
  }
  safe(settings: Settings) {
    return (
      !this.invalid &&
      this.origin === (settings.localSpeech ? 'local' : activeStt(settings)?.endpoint.baseUrl) &&
      !unsafeTranscript(this.snapshot.body!, settings) &&
      !unsafeTranscript(this.cursor.script.rows.join('\n'), settings)
    )
  }
  watch(db: AppDB, invalidate: () => void) {
    this.sub = liveQuery(() => scriptSnapshot(db).catch(() => null)).subscribe({
      next: (s) => {
        if (!this.same(s)) invalidate()
      },
      error: invalidate,
    })
  }
  async verify(db: AppDB) {
    if (this.invalid || !this.same(await abortable(scriptSnapshot(db), AbortSignal.timeout(15000)).catch(() => null)))
      throw new Error(unavailable)
  }
  stop() {
    this.sub?.unsubscribe()
    this.interrupt()
    this.invalid = true
    this.snapshot = { generation: '', revision: undefined, body: undefined }
    this.cursor = new ReadingPosition({ text: '', starts: [], rows: [] })
  }
  notice: string | undefined
  preview: PresentationPreview | undefined
  private pages: string[] = []
  private page = 0
  private release: (() => void) | undefined
  begin(preview: PresentationPreview, release: () => void) {
    this.interrupt()
    this.notice = undefined
    this.preview = preview
    this.release = release
    this.refresh()
  }
  show(preview: PresentationPreview, pages: string[]) {
    if (this.preview !== preview || preview.lifetime.signal.aborted) return
    this.pages = pages
    this.page = 0
    this.refresh()
  }
  interrupt() {
    this.preview?.stop()
    this.preview = undefined
    this.pages = []
    this.release?.()
    this.release = undefined
    clearTimeout(this.timer)
    this.peek = undefined
    this.cursor.interrupt()
  }
  hear(text: string, speaker: string, at: number, start = at) {
    if (!this.invalid && !this.preview) this.cursor.hear(text, speaker, at, start)
  }
  get state() {
    return {
      notice: this.notice,
      hold: this.preview?.view,
      line: this.cursor.line + 1,
      total: this.cursor.script.rows.length,
      focus: this.focus,
      invalid: this.invalid,
    }
  }
  control(action: number | 'focus') {
    if (this.invalid) return
    if (this.preview) return
    if (action === 'focus') this.focus = !this.focus
    else {
      this.interrupt()
      this.cursor.select(action - 1)
    }
    this.refresh()
  }
  scroll(direction: number) {
    if (this.invalid) return
    if (this.preview) {
      const next = this.page + direction
      if (next < 0 || next >= this.pages.length) this.interrupt()
      else this.page = next
      this.refresh()
      return
    }
    this.peek = Math.max(
      0,
      Math.min(this.cursor.script.rows.length - 1, (this.peek ?? this.cursor.line) + direction * (this.focus ? 2 : 5)),
    )
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.peek = undefined
      this.refresh()
    }, 4000)
    this.refresh()
  }
  frame(status: string, paused: boolean, hide: boolean): Frame {
    const {
      line,
      script: { rows },
    } = this.cursor
    if (this.preview && !this.invalid && !paused) {
      const main = this.pages[this.page]
      const footer = main
        ? '資料回答　' +
          pageMarker(this.page, this.pages.length) +
          (this.page + 1 === this.pages.length ? '　下で台本へ' : '　下で次へ')
        : '読み位置を保持　スワイプで台本へ'
      return {
        layout: pagedLayout('reader'),
        images: {},
        text: { status, footer, main: main ?? 'スマホで資料を確認中' },
      }
    }
    const target = this.peek ?? line
    const start = Math.max(0, target - 1)
    const body = rows
      .slice(start, start + (this.focus ? 3 : 7))
      .map((row, i) => (i + start === line ? '▶ ' : '　 ') + row)
      .join('\n')
    const label = paused ? '停止中' : this.peek !== undefined ? '先読み' : this.focus ? '集中' : '追従中'
    const hint = paused ? 'タップで再開' : this.peek !== undefined ? '自動で戻る' : 'タップで停止'
    return {
      layout: pagedLayout('reader'),
      images: {},
      text: {
        main: this.invalid ? '台本を確認できません' : paused && hide ? '停止中' : body,
        footer: this.invalid
          ? 'スマホで終了してください'
          : label + '　' + (target + 1) + '/' + rows.length + '行　' + hint,
        status,
      },
    }
  }
}
