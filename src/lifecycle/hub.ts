import { liveQuery } from 'dexie'
import type { Agenda } from '../agenda'
import type { HubTool, Settings } from '../config'
import type { AppDB } from '../db'
import { apertureBitmap, weatherBitmap } from '../glasses/aperture'
import type { Frame } from '../glasses/frame'
import type { Gesture } from '../glasses/input'
import { hubLayout, hubTaskLayout, roleInnerWidth, startLayout } from '../glasses/layout'
import { HUB, LENS_TEXT, toolLabels } from '../glasses/strings'
import { fitLine, pageMarker, sanitizeGlyphs } from '../glasses/text'
import { compareTasks, type TaskRow } from '../tasks'
import { Weather } from '../weather'
import { Briefs, type SavedBrief } from './briefs'
import { LensCalendar, nextLine } from './calendar'
import { readerPages, readerText } from './reader'
import { TaskColumns } from './task-columns'

type Choice = HubTool | 'weather'
type Options = Settings['hub']
export function visibleTools(h: Options, translate: boolean, calendar = false): HubTool[] {
  const tools = h.tools.filter((t) => (translate || t !== 'translate') && (calendar || t !== 'calendar'))
  return tools.length ? tools : ['record']
}
const clockFormat = (hourCycle: 'h11' | 'h23') =>
  new Intl.DateTimeFormat('ja-JP', {
    month: '2-digit',
    day: '2-digit',
    hour: hourCycle === 'h11' ? 'numeric' : '2-digit',
    minute: '2-digit',
    hourCycle,
  })
export function hubClock(date: Date, h: Options) {
  const p = Object.fromEntries(
    clockFormat(h.hour12 ? 'h11' : 'h23')
      .formatToParts(date)
      .map(({ type, value }) => [type, value]),
  )
  const day = h.dayFirst ? [p.day, p.month] : [p.month, p.day]
  return day.join('/') + '　' + (p.dayPeriod ?? '') + p.hour + ':' + p.minute
}
const taskLayout = hubTaskLayout()
const width = roleInnerWidth(taskLayout, 'main')
const blank: Frame = { layout: startLayout(), text: { main: '', status: '' }, images: {} }

/** Only owns Start. Never forwards a wake or a page transition to a recording action. */
export class IdleHub {
  private remote: TaskColumns | undefined
  private calendar: LensCalendar | undefined
  private connection: string | undefined
  private screen: 'tools' | 'modes' | 'tasks' | 'detail' = 'tools'
  private selected: Choice = 'record'
  private tools: Choice[] = []
  private visible = false
  private asleep = false
  private clock?: ReturnType<typeof setTimeout> | undefined
  private sleep?: ReturnType<typeof setTimeout> | undefined
  private sub: { unsubscribe(): void } | undefined
  private rows: TaskRow[] | null | undefined
  private index = 0
  private page = 0
  private pages: string[] = []
  private style: Options['style'] = 'modes'
  readonly weather: Weather
  readonly briefs: Briefs
  constructor(
    private db: AppDB,
    private now: () => number,
    private redraw: () => void,
    private translate: boolean,
    private agenda?: Agenda,
    private lensTasks?: import('../google-task-lens').TaskLens,
  ) {
    this.briefs = new Briefs(db, redraw)
    this.weather = new Weather(redraw, now)
  }
  private unsubscribe() {
    this.sub?.unsubscribe()
    this.sub = undefined
    this.rows = undefined
  }
  leave() {
    this.remote?.close()
    this.remote = undefined
    this.briefs.clear()
    this.calendar?.close()
    this.calendar = undefined
    this.weather.stop()
    this.visible = false
    this.asleep = false
    this.screen = 'tools'
    this.unsubscribe()
    clearTimeout(this.clock)
    this.clock = undefined
    this.cancelSleep()
    this.pages = []
  }
  private cancelSleep() {
    clearTimeout(this.sleep)
    this.sleep = undefined
  }
  private observe() {
    if (this.sub) return
    const update = (rows: TaskRow[] | null) => {
      const prior = this.rows?.[this.index]
      this.rows = rows
      const pos = rows?.findIndex((r) => r.id === prior?.id) ?? -1
      this.index =
        this.index === -1 && this.lensTasks?.available()
          ? -1
          : pos < 0
            ? Math.max(0, Math.min(this.index, (rows?.length ?? 0) - 1))
            : pos
      if (this.screen === 'detail' && (pos < 0 || rows?.[pos]?.revision !== prior?.revision)) {
        this.screen = 'tasks'
        this.pages = []
      }
      this.redraw()
    }
    this.sub = liveQuery(async () =>
      (await this.db.tasks.toArray()).filter((r) => r.status === 'open').sort(compareTasks),
    ).subscribe({ next: update, error: () => update(null) })
  }
  frame(base: Frame, h: Options, region: Settings['weather'] = null, savedId: SavedBrief | null = null): Frame {
    this.weather.configure(region)
    if (base.layout.screen !== 'start' || h.style === 'modes') {
      if (this.visible) this.leave()
      this.style = h.style
      return base
    }
    const connection = this.agenda?.generation
    const tools: Choice[] = visibleTools(h, this.translate, !!connection)
    const changed =
      this.connection !== connection ||
      this.style !== h.style ||
      this.tools.filter((t) => t !== 'weather').join() !== tools.join()
    if (region && h.style !== 'plain') tools.push('weather')
    if (changed) {
      this.leave()
      this.style = h.style
      this.selected = tools[0]!
    }
    this.connection = connection
    this.tools = tools
    if (!tools.includes(this.selected)) this.selected = tools[0]!
    this.visible = true
    const status = base.text.status ?? ''
    if (!h.briefs || this.calendar || this.screen !== 'tools' || this.asleep || h.style === 'plain') this.briefs.clear()
    if (this.calendar) {
      this.cancelSleep()
      this.weather.stop()
      this.unsubscribe()
      if (!this.clock)
        this.clock = setTimeout(
          () => {
            this.clock = undefined
            this.redraw()
          },
          60000 - (this.now() % 60000),
        )
      return this.calendar.frame(this.now(), status)
    }
    if (this.screen !== 'tools' || !h.blank || status) {
      this.cancelSleep()
      this.asleep = false
    } else if (!this.asleep && !this.sleep) {
      this.sleep = setTimeout(() => {
        this.asleep = true
        this.redraw()
      }, 30000)
    }
    if (this.screen !== 'tools' || this.asleep || h.style === 'plain') {
      this.weather.stop()
      clearTimeout(this.clock)
      this.clock = undefined
    } else if (!this.clock) {
      this.clock = setTimeout(
        () => {
          this.clock = undefined
          this.redraw()
        },
        60000 - (this.now() % 60000),
      )
    }
    if (this.asleep || this.screen === 'modes') {
      this.unsubscribe()
      if (this.asleep) return blank
      const main = base.text.main ?? ''
      return { ...base, text: { ...base.text, main: main.slice(0, -LENS_TEXT.startHint.length) + HUB.backHint } }
    }
    if (this.remote) return this.remote.frame(status)
    if (this.index === -1 && !this.lensTasks?.available()) this.index = 0
    if (h.style !== 'plain' || this.screen !== 'tools') this.observe()
    else this.unsubscribe()
    if (this.screen !== 'tools') return this.tasks(status)
    const reading = region && h.style !== 'plain' ? this.weather.show(region) : null
    const layout = hubLayout(h.style, !!reading)
    const idx = tools.indexOf(this.selected)
    const [title, detail] = base.text.main?.split('\n') ?? []
    const warning =
      tools.includes('record') &&
      (detail?.startsWith(LENS_TEXT.autoMemory) || detail === LENS_TEXT.namedSearch || detail === LENS_TEXT.namedPhoto)
        ? '　' + detail
        : ''
    const lines = tools.map(
      (id, i) =>
        (i === idx ? '● ' : '　') +
        (id === 'weather' ? HUB.weather : toolLabels[id]) +
        (id === 'record' && title ? '　' + readerText(title) : ''),
    )
    const next = this.agenda && tools.includes('calendar') ? [nextLine(this.agenda, this.now())] : []
    const card =
      h.briefs && h.style !== 'plain'
        ? this.briefs.card(
            this.now(),
            tools.includes('calendar') ? this.agenda : undefined,
            tools.includes('tasks') ? this.rows : undefined,
            savedId,
          )
        : undefined
    const count = this.rows === null ? HUB.failed : this.rows === undefined ? '…' : String(this.rows.length)
    const notice = card ? ['タップで閉じる　' + card.line, HUB.count + count] : []
    const capacity = (h.style === 'plain' ? 5 : 6) - next.length - notice.length
    const first = Math.max(0, idx + 1 - capacity)
    const main = [...notice, ...next, pageMarker(idx, tools.length) + warning, ...lines.slice(first, first + capacity)]
      .map((l) => fitLine(sanitizeGlyphs(l), roleInnerWidth(layout, 'main') - 4))
      .join('\n')
    if (h.style === 'plain') return { layout, text: { main, status }, images: {} }
    return {
      layout,
      text: {
        main,
        status,
        footer: fitLine(
          hubClock(new Date(this.now()), h).replace('　', reading ? ' ' : '　') +
            (reading ? ' ' + reading.text + (reading.icon ? ' Open-Meteo' : '') : ''),
          roleInnerWidth(layout, 'footer') - 4,
        ),
        trigger: fitLine(
          card?.title ?? (reading && this.rows === null ? '件数失敗' : HUB.count + count),
          roleInnerWidth(layout, 'trigger') - 4,
        ),
      },
      images: { aperture: apertureBitmap('paused'), ...(reading ? { weather: weatherBitmap(reading.icon) } : {}) },
    }
  }
  private tasks(status: string): Frame {
    const rows = this.rows
    let main: string = rows === null ? HUB.retry : rows ? HUB.empty : HUB.loading
    let footer = HUB.tasks
    if (this.lensTasks?.available() && this.screen === 'tasks') {
      const labels = ['全リスト', ...(rows?.map((row) => row.title) ?? [])]
      if (!rows?.length) labels.push(main)
      const at = this.index + 1
      const start = Math.max(0, Math.min(at - 3, labels.length - 7))
      main = labels
        .slice(start, start + 7)
        .map((title, i) => fitLine((start + i === at ? '● ' : '　') + readerText(title).replace(/\s+/g, ' '), width))
        .join('\n')
      if (rows?.length) footer += '　' + pageMarker(at, labels.length)
    } else if (rows?.length) {
      footer += '　' + pageMarker(this.index, rows.length)
      if (this.screen === 'detail') {
        main = this.pages[this.page]!
        footer += '　' + pageMarker(this.page, this.pages.length)
      } else {
        const start = Math.max(0, Math.min(this.index - 3, rows.length - 7))
        main = rows
          .slice(start, start + 7)
          .map((r, i) =>
            fitLine((start + i === this.index ? '● ' : '　') + readerText(r.title).replace(/\s+/g, ' '), width),
          )
          .join('\n')
      }
    }
    return {
      positionRequired: true,
      layout: taskLayout,
      text: { main: fitBody(main), footer: fitLine(footer, width), status },
      images: {},
    }
  }
  input(g: Gesture): Choice | 'handled' | 'woke' | undefined {
    if (!this.visible) return
    this.cancelSleep()
    if (this.asleep) {
      this.asleep = false
      this.redraw()
      return 'woke'
    }
    if (this.remote) {
      if (g.kind === 'longPress') return
      if (!this.remote.input(g)) {
        this.remote.close()
        this.remote = undefined
      }
      this.redraw()
      return 'handled'
    }
    if (this.calendar) {
      if (g.kind === 'doubleClick') {
        this.calendar.close()
        this.calendar = undefined
      } else this.calendar.input(g)
      this.redraw()
      return 'handled'
    }
    const delta = g.kind === 'scrollDown' ? 1 : g.kind === 'scrollUp' ? -1 : 0
    if (g.kind === 'longPress') return
    if (g.kind === 'doubleClick') {
      if (this.screen === 'tools') return
      this.screen = this.screen === 'detail' ? 'tasks' : 'tools'
      this.pages = []
    } else if (this.screen === 'modes') return
    else if (this.screen === 'tools') {
      if (this.briefs.dismiss() && g.kind === 'click') {
        this.redraw()
        return 'handled'
      }
      if (g.kind === 'click') {
        if (this.selected === 'calendar' && this.agenda)
          this.calendar = new LensCalendar(this.agenda, this.db, this.now(), this.redraw)
        else if (this.selected === 'record') this.screen = 'modes'
        else if (this.selected === 'tasks') {
          this.index = this.lensTasks?.available() ? -1 : 0
          this.screen = 'tasks'
        } else {
          this.redraw()
          return this.selected
        }
      } else
        this.selected = this.tools[(this.tools.indexOf(this.selected) + delta + this.tools.length) % this.tools.length]!
    } else if (this.screen === 'detail') {
      this.page = Math.max(0, Math.min(this.page + delta, this.pages.length - 1))
    } else if (this.lensTasks?.available() && delta) {
      this.index = Math.max(-1, Math.min(this.index + delta, this.rows === null ? 0 : (this.rows?.length ?? 0) - 1))
    } else if (this.index === -1 && g.kind === 'click') {
      const access = this.lensTasks?.open(() => {
        this.remote = undefined
        this.redraw()
      })
      if (access) this.remote = new TaskColumns(access, this.redraw)
    } else if (this.rows === null && g.kind === 'click') this.unsubscribe()
    else if (this.rows?.length) {
      this.index = Math.max(0, Math.min(this.index + delta, this.rows.length - 1))
      if (g.kind === 'click') {
        const row = this.rows[this.index]!
        this.pages = readerPages(
          (row.urgent ? HUB.urgent : '') +
            row.category +
            '　' +
            (row.due ?? HUB.undated) +
            '\n' +
            readerText(row.title),
        )
        this.page = 0
        this.screen = 'detail'
      }
    }
    this.redraw()
    return 'handled'
  }
  get idleForReply() {
    return !this.calendar && this.screen === 'tools' && !this.asleep
  }
  get active() {
    return this.visible
  }
}
function fitBody(s: string) {
  return s.includes('\n') ? s : fitLine(s, width)
}
