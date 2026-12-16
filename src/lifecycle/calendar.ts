import type { Agenda, Snapshot } from '../agenda'
import type { CalendarEvent } from '../calendar'
import { type AppDB, localDay, nextMidnight } from '../db'
import type { Frame } from '../glasses/frame'
import type { Gesture } from '../glasses/input'
import { calendarColumns, gridLayout, hubTaskLayout } from '../glasses/layout'
import { fitLine, sanitizeGlyphs } from '../glasses/text'

const views = ['day', 'week', 'month'] as const
type View = (typeof views)[number]
const label = { day: '日', week: '週', month: '月' }
const weekdays = '日月火水木金土'
const messages = {
  off: '予定なし',
  loading: '予定を読込中',
  storage: '連携を確認',
  renewal: '連携更新失敗',
  permission: '認証を確認',
  network: '予定取得失敗',
  stopped: '予定読込停止',
}
const line = (s: string) => fitLine(sanitizeGlyphs(s), 564)
const date = (at: number) => {
  const d = new Date(at)
  return d.getMonth() + 1 + '/' + d.getDate() + '(' + weekdays[d.getDay()] + ')'
}
const clock = (at: number) => {
  const d = new Date(at)
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
}
export function shiftDay(at: number, offset: number) {
  const d = new Date(at)
  return +new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset)
}
export function calendarRange(view: View, day: number) {
  const first = view === 'month' ? shiftDay(day, 1 - new Date(day).getDate()) : day
  const from = view === 'day' ? day : shiftDay(first, -new Date(first).getDay())
  return [from, shiftDay(from, view === 'day' ? 1 : view === 'week' ? 7 : 42)] as const
}
export function nextLine(agenda: Agenda, now: number) {
  const { phase, events } = agenda.snapshot()
  if (phase !== 'ready') return messages[phase]
  const e = events.find((e) => e.end > now)
  if (!e) return '次の予定なし'
  const when =
    e.start <= now
      ? '開催中'
      : localDay(e.start) === localDay(now)
        ? '次'
        : localDay(e.start) === localDay(nextMidnight(now))
          ? '次　明日'
          : '次　' + date(e.start)
  return line(when + ' ' + (e.allDay ? '終日' : clock(e.start)) + '　' + agenda.title(e))
}
const overlap = (e: CalendarEvent, a: number, b: number) => e.start < b && e.end > a
export function hours(day: number, events: readonly CalendarEvent[]) {
  const end = nextMidnight(day)
  const timed = events.filter((e) => !e.allDay)
  const slots = Array.from({ length: 24 }, () => [] as { a: number; b: number }[])
  const step = end - day === 86400000 ? 3600000 : 60000
  for (let a = day; a < end; a += step) {
    const parts = slots[new Date(a).getHours()]!
    const last = parts.at(-1)
    if (last?.b === a) last.b = a + step
    else parts.push({ a, b: a + step })
  }
  return slots
    .map((parts, i) => {
      const busy = parts.some(({ a, b }) => timed.some((e) => overlap(e, a, b)))
      const normal = parts.reduce((n, p) => n + p.b - p.a, 0) === 3600000
      return (i % 6 === 0 ? String(i) : '') + (busy ? '■' : normal ? '□' : '×')
    })
    .join('')
}
function page(lines: string[], footer: string, status: string): Frame {
  return {
    layout: hubTaskLayout(),
    positionRequired: true,
    text: { main: lines.map(line).join('\n'), footer: line(footer), status },
    images: {},
  }
}
const timeOf = (e: CalendarEvent, day: number) => (e.allDay ? '終日' : e.start < day ? '継続' : clock(e.start))
export class LensCalendar {
  private view: View = 'day'
  private day: number
  private chooser: number | undefined
  private loading = true
  private failure = ''
  private zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  private closed = false
  private revision = 0
  private generation
  private retry = false
  constructor(
    private agenda: Agenda,
    private db: AppDB,
    now: number,
    private redraw: () => void,
  ) {
    this.day = shiftDay(now, 0)
    this.generation = agenda.generation
    void db.lensPreferences
      .get('calendar')
      .then(
        (row) => {
          if (row && views.includes(row.view)) this.view = row.view
        },
        () => {
          this.failure = '表示設定を読めません'
        },
      )
      .finally(() => {
        this.loading = false
        if (!this.closed) this.redraw()
      })
  }
  close() {
    this.closed = true
    this.agenda.closeLens()
  }
  private select(view: View) {
    this.view = view
    this.chooser = undefined
    this.failure = ''
    const revision = ++this.revision
    const db = this.db
    void db
      .transaction('rw', db.lensPreferences, db.deletion, async () => {
        if (
          (await db.deletion.get('all')) ||
          !this.generation ||
          this.agenda.generation !== this.generation ||
          revision !== this.revision
        )
          return
        await db.lensPreferences.put({ id: 'calendar', view })
      })
      .catch(() => {
        if (!this.closed && revision === this.revision) {
          this.failure = '表示設定を保存できません'
          this.redraw()
        }
      })
  }
  input(g: Gesture) {
    if (this.loading) return
    const delta = g.kind === 'scrollDown' ? 1 : g.kind === 'scrollUp' ? -1 : 0
    if (g.kind === 'longPress') this.chooser = views.indexOf(this.view)
    else if (this.chooser !== undefined) {
      if (delta) this.chooser = (this.chooser + delta + 3) % 3
      else if (g.kind === 'click') this.select(views[this.chooser]!)
    } else if (delta) this.day = shiftDay(this.day, delta)
    else if (g.kind === 'click') {
      if (this.retry) {
        this.agenda.closeLens()
        if (this.agenda.snapshot().phase !== 'ready') void this.agenda.refresh()
      } else this.select(views[(views.indexOf(this.view) + 1) % 3]!)
    }
  }
  frame(now: number, status: string): Frame {
    if (this.loading) return page(['表示設定を読込中'], 'ダブルタップで戻る', status)
    if (this.chooser !== undefined)
      return page(
        ['表示を選択', ...views.map((v, i) => (i === this.chooser ? '● ' : '　') + label[v] + '表示')],
        '上下で選択　タップで決定',
        status,
      )
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (zone !== this.zone) {
      this.zone = zone
      this.day = shiftDay(now, 0)
    }
    const day = this.day,
      view = this.view
    const [from, to] = calendarRange(view, day)
    const data: Snapshot = this.agenda.lens(from, to)
    const head =
      (this.failure ? this.failure + '　' : new Date(day).getFullYear() + '年 ') +
      date(day) +
      '　' +
      label[view] +
      '表示'
    this.retry = data.phase !== 'ready' && data.phase !== 'loading'
    if (data.phase !== 'ready')
      return page([head, messages[data.phase]], this.retry ? 'タップで再試行' : '上下で日を移動', status)
    const entries = (at: number) => {
      const end = nextMidnight(at)
      return data.events.filter((e) => overlap(e, at, end))
    }
    const rows = entries(day)
    const cutoff = day === shiftDay(now, 0) ? now : day
    const next = rows.find((e) => e.end > cutoff && !e.allDay) ?? rows.find((e) => e.end > cutoff) ?? rows[0]
    const summary = (e: CalendarEvent) => timeOf(e, day) + '　' + this.agenda.title(e)
    const notice = status
    const help = '上下で日移動　タップで切替　長押しで選択'
    if (view === 'day') {
      const ordered = next ? [next, ...rows.filter((e) => e !== next)] : []
      const rest = ordered.length > 5
      const list = ordered.slice(0, rest ? 4 : 5).map(summary)
      if (rest) list.push('ほか' + (rows.length - 4) + '件')
      return page(
        [
          head + (nextMidnight(day) - day === 86400000 ? '' : '　時差変更'),
          hours(day, rows),
          ...(list.length ? list : ['予定なし']),
        ],
        help,
        notice,
      )
    }
    const columns = Object.fromEntries(
      calendarColumns.map((role, i) => {
        const at = shiftDay(from, i)
        const weekday = weekdays[i]!
        if (view === 'month') {
          const weeks = Array.from({ length: 6 }, (_, w) => {
            const cell = shiftDay(at, 7 * w)
            const d = new Date(cell)
            if (d.getMonth() !== new Date(day).getMonth()) return '　'
            return (cell === day ? '●' : '') + d.getDate() + (entries(cell).length ? '・' : '')
          })
          return [role, [weekday, ...weeks].join('\n')]
        }
        const events = entries(at)
        const times = events.slice(0, 4).map((e) => timeOf(e, at))
        return [
          role,
          [
            (at === day ? '●' : '') + weekday,
            String(new Date(at).getDate()),
            (events.length > 99 ? '99+' : events.length) + '件',
            ...times,
          ].join('\n'),
        ]
      }),
    )
    return {
      layout: gridLayout(view + from),
      text: {
        ...columns,
        main: [head + '　' + rows.length + '件', next ? summary(next) : '予定なし', notice || help]
          .map(line)
          .join('\n'),
      },
      images: {},
    }
  }
}
