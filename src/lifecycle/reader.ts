import { liveQuery } from 'dexie'
import type { Settings } from '../config'
import { type AppDB, listSessions, participantLabel, type SessionRow, sessionDetail } from '../db'
import type { Frame } from '../glasses/frame'
import type { Gesture } from '../glasses/input'
import { PAGE_LINES, pagedLayout, roleInnerWidth } from '../glasses/layout'
import { READER as R } from '../glasses/strings'
import { fitLine, pageMarker, readerBody, unsafeTranscript, wrapLines } from '../glasses/text'
import { sameAction } from '../recap-store'
import { statusText } from '../tasks'
import { earlierMinute, fmtDateTime, gapText, MINUTE_UNANSWERED, recapLabels, SPEAKER_LABEL } from '../ui/format'

type Detail = NonNullable<Awaited<ReturnType<typeof sessionDetail>>>
const layout = pagedLayout('reader')
const width = roleInnerWidth(layout, 'main')
export function readerText(s: string) {
  return readerBody(s) || R.omitted
}
function line(s: string) {
  return fitLine(readerText(s).replace(/\s+/g, ' '), width)
}
export function readerPages(s: string) {
  const pages: string[] = []
  let current: string[] = []
  for (const row of wrapLines(readerText(s).replace(/\n\s*\n/g, '\n'), width)) {
    if (current.length === PAGE_LINES || [...current, row].join('\n').length > 900) {
      pages.push(current.join('\n'))
      current = []
    }
    current.push(row)
  }
  pages.push(current.join('\n'))
  return pages
}

export function readerItems(d: Detail, part: number): string[] {
  const { session: s, recap, minutes, cues, segments } = d
  const points = recap?.points ?? []
  const result: string[] = []
  const statuses = new Map(d.tasks.map((t) => [t.minuteId, t.status]))
  for (const p of points) {
    if (
      part === 0 ||
      (part === 1 && (p.kind === 'key' || p.kind === 'decision')) ||
      (part === 2 && p.kind === 'action' && recap && !minutes.some((m) => sameAction(m, recap, p)))
    )
      result.push(recapLabels[p.kind] + '　' + p.text)
  }
  if (part === 1 || part === 2)
    for (const m of minutes) {
      if ((m.kind === 'todo') !== (part === 2)) continue
      const prefix = earlierMinute(s, m) ? R.old : ''
      result.push(
        prefix +
          (m.kind === 'todo'
            ? statusText[(m.id !== undefined ? statuses.get(m.id) : undefined) ?? m.status ?? 'open'] + '　'
            : '') +
          m.text +
          (m.kind === 'qa' ? '\n' + (m.answer || MINUTE_UNANSWERED) : ''),
      )
    }
  if (part === 3)
    for (const c of cues)
      if (c.text.trim())
        result.push(
          (s.transcriptRevision ? R.old : '') + c.label + '　' + c.text + (c.trigger ? '\n「' + c.trigger + '」' : ''),
        )
  if (part === 4) {
    const clock = new Intl.DateTimeFormat('ja-JP', { hour: '2-digit', minute: '2-digit' })
    const gaps = s.gaps.filter((g) => g.to > g.from).sort((a, b) => a.from - b.from)
    let i = 0
    for (const row of segments) {
      const text = (row.editedText ?? row.text).trim()
      if (!text) continue
      while (i < gaps.length && gaps[i]!.to <= row.at) {
        if (result.length) result.push(gapText(gaps[i]!))
        i++
      }
      const who =
        participantLabel(s.participants, row.participantId) ??
        (row.speaker === 'unknown' ? '話者不明' : SPEAKER_LABEL[row.speaker])
      result.push(clock.format(row.at) + '　' + who + '\n' + text)
    }
  }
  return result
}

export class LensReader {
  private sub?: { unsubscribe(): void }
  private token = Symbol()
  private sessions: SessionRow[] = []
  private selected = 0
  private detail: Detail | null = null
  private id: string | undefined
  private message = ''
  private part = 0
  private items: string[] | null = null
  private item = 0
  private page = 0
  private pages: string[] = []
  private epoch = 0
  constructor(
    private db: AppDB,
    private show: (frame: Frame) => void,
    private exit: () => void,
    private notify: () => void,
    private settings: () => Settings,
  ) {}
  get sessionId() {
    return this.id
  }
  private clear() {
    this.epoch++
    this.sub?.unsubscribe()
    this.db.retentionHolds.delete(this.token)
    this.detail = null
    this.sessions = []
    this.items = null
    this.pages = []
  }
  dispose() {
    this.clear()
  }
  open(id?: string) {
    this.clear()
    this.id = id
    this.message = R.loading
    this.draw()
    if (id) this.db.retentionHolds.set(this.token, id)
    const epoch = this.epoch
    const load = async () => (id ? sessionDetail(this.db, id) : listSessions(this.db))
    const failed = () => {
      if (epoch !== this.epoch) return
      this.clear()
      this.message = R.failed
      this.draw()
    }
    this.sub = liveQuery(() => load().catch(() => false as const)).subscribe({
      error: failed,
      next: (data) => {
        if (epoch !== this.epoch) return
        if (data === false) return failed()
        this.message = ''
        if (Array.isArray(data)) {
          const selected = this.sessions[this.selected]?.id
          this.sessions = data
          const index = selected ? data.findIndex((s) => s.id === selected) : -1
          this.selected = index >= 0 ? index : Math.max(0, Math.min(data.length - 1, this.selected))
          if (!data.length) this.message = R.empty
        } else if (!data || data.session.endedAt === null) {
          this.clear()
          this.message = R.missing
        } else {
          this.detail = data
          if (this.items) {
            const next = readerItems(data, this.part)
            if (next.length !== this.items.length || next.some((t, i) => t !== this.items?.[i])) {
              this.items = null
              this.pages = []
            }
          }
        }
        this.draw()
      },
    })
    this.notify()
  }
  input(g: Gesture) {
    if (g.kind === 'longPress') return this.exit()
    if (g.kind === 'doubleClick') {
      if (this.items) {
        this.items = null
        this.pages = []
        this.draw()
      } else if (this.id) this.open()
      else this.exit()
      return
    }
    if (this.message) {
      if (g.kind === 'click' && this.message === R.failed) this.open(this.id)
      return
    }
    if (g.kind === 'click') {
      if (!this.detail) {
        this.part = 0
        this.open(this.sessions[this.selected]?.id)
        return
      }
      if (!this.items) {
        this.items = readerItems(this.detail, this.part)
        this.move(0, false)
      }
      return
    }
    const delta = g.kind === 'scrollUp' ? -1 : 1
    if (!this.detail) this.selected = Math.max(0, Math.min(this.sessions.length - 1, this.selected + delta))
    else if (!this.items) this.part = Math.max(0, Math.min(R.parts.length - 1, this.part + delta))
    else if (this.page + delta >= 0 && this.page + delta < this.pages.length) this.page += delta
    else if (this.item + delta >= 0 && this.item + delta < this.items.length)
      return this.move(this.item + delta, delta < 0)
    this.draw()
  }
  private move(item: number, last: boolean) {
    this.item = item
    this.paginate()
    this.page = last ? this.pages.length - 1 : 0
    this.draw()
  }
  private paginate() {
    const text = this.items?.[this.item] ?? R.none
    this.pages = unsafeTranscript(text, this.settings()) ? [R.omitted] : readerPages(text)
  }
  settingsChanged() {
    if (this.items) {
      this.paginate()
      this.page = Math.min(this.page, this.pages.length - 1)
    }
    this.draw()
  }
  draw() {
    let main = this.message,
      footer: string = R.back
    if (!main) {
      const s = this.detail?.session ?? this.sessions[this.selected]!
      const settings = this.settings()
      const safeLine = (text: string) => (unsafeTranscript(text, settings) ? R.omitted : line(text))
      const title = safeLine(s.title || (!s.hideAutoTitle && s.post?.title ? R.ai + s.post.title : s.modeName))
      if (!this.detail) {
        main = [
          R.list + ' ' + pageMarker(this.selected, this.sessions.length),
          fmtDateTime(s.startedAt),
          safeLine(s.modeName),
          ...(title === safeLine(s.modeName) ? [] : [title]),
        ].join('\n')
        footer = R.choose
      } else if (!this.items) {
        const notes = [
          s.saveIncomplete && R.partial,
          s.endMinutesLimited && R.limited,
          s.gaps.some((g) => g.to > g.from) && R.gap,
          this.detail.recap?.uncited?.length && R.uncited,
        ]
          .filter(Boolean)
          .join(' ')
        main = [
          title,
          ...R.parts.map((p, i) => (i === this.part ? '> ' : '  ') + p),
          ...(notes ? [line(notes)] : []),
        ].join('\n')
        footer = R.choose
      } else {
        main = this.pages[this.page] ?? R.none
        footer = [
          R.parts[this.part],
          this.items.length ? pageMarker(this.item, this.items.length) : '',
          this.pages.length > 1 ? pageMarker(this.page, this.pages.length) : '',
          R.back,
        ]
          .filter(Boolean)
          .join(' ')
      }
    }
    this.show({ layout, text: { main, footer: line(footer) }, images: {} })
  }
}
