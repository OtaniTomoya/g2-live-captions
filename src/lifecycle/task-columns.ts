import type { Frame } from '../glasses/frame'
import type { Gesture } from '../glasses/input'
import { hubTaskLayout, roleInnerWidth, taskColumnsLayout } from '../glasses/layout'
import { readerPages } from '../glasses/reader-text'
import { READER } from '../glasses/strings'
import { captionText, fitLine, pageMarker, presentationText, unsafeTranscript } from '../glasses/text'
import { googleTaskItems } from '../google-task-items'
import { googleDefaultList, googleTaskLists } from '../google-task-lists'
import { type Source, taskReader } from '../google-task-read'

export type TaskAccess = {
  read: (signal: AbortSignal) => Promise<Source>
  close: () => void
  reject: () => void
}
const columns = taskColumnsLayout()
const detail = hubTaskLayout()
type Lists = Exclude<Awaited<ReturnType<ReturnType<typeof googleTaskLists>>>, { error: string }>
type Tasks = Exclude<Awaited<ReturnType<ReturnType<typeof googleTaskItems>['load']>>, { error: string }>
type List = { title: string; candidate?: Lists['items'][number] }
function hasAddress(value: string) {
  return [...value.matchAll(/[a-z][a-z0-9+.-]*:[^\s]+/gi)].some(([candidate]) => URL.canParse(candidate))
}
function clean(source: Source, value: string) {
  const visible = presentationText(captionText(value)).replace(/\s+/g, ' ').trim()
  return visible &&
    !hasAddress(visible) &&
    !unsafeTranscript(visible, source.settings) &&
    !taskReader(source).unsafe(visible.replace(/\s/g, ''))
    ? visible
    : READER.omitted
}
function column(rows: string[], at: number, role: 'main' | 'trigger') {
  const start = Math.max(0, Math.min(at - 3, rows.length - 7))
  return rows
    .slice(start, start + 7)
    .map((title, i) => fitLine((start + i === at ? '● ' : '　') + title, roleInnerWidth(columns, role) - 4))
    .join('\n')
}

export class TaskColumns {
  private unsafe = (value: string) => !value
  private lists: List[] = []
  private titles: string[] = []
  private nextList: Lists['next']
  private nextTask: Tasks['next']
  private list = 0
  private task = 0
  private initial = ''
  private shown = -1
  private right = false
  private pending: AbortController | undefined
  private failed = false
  private closed = false
  private listLimit = false
  private partial = false
  private pages: string[] = []
  private page = 0
  constructor(
    private access: TaskAccess,
    private redraw: () => void,
  ) {
    void this.fetch('start')
  }
  close() {
    this.closed = true
    this.access.close()
  }
  private async fetch(action: 'start' | 'lists' | 'select' | 'more') {
    const request = new AbortController()
    this.pending = request
    this.failed = false
    try {
      const source = { ...(await this.access.read(request.signal)), requestSignal: request.signal }
      if (this.closed || request.signal.aborted) return
      this.unsafe = (value: string) =>
        unsafeTranscript(value, source.settings) ||
        taskReader(source).unsafe(value.replace(/\s/g, '')) ||
        hasAddress(value.replace(/\n/g, '')) ||
        presentationText(value) !== value
      const check = <T extends object>(result: T): Exclude<T, { error: string }> => {
        if (this.closed || !taskReader(source).live()) throw Error()
        if ('error' in result) {
          if (result.error === 'access') this.access.reject()
          throw Error()
        }
        return result as Exclude<T, { error: string }>
      }
      if (action === 'start') {
        const first = check(await googleDefaultList(source))
        this.initial = first.id
        this.lists = [{ title: clean(source, first.title) }]
      }
      if (action === 'start' || action === 'lists') {
        const page = check(await (action === 'start' ? googleTaskLists(source)() : this.nextList!(source)))
        for (const candidate of page.items)
          if (!candidate.matches(this.initial)) this.lists.push({ candidate, title: clean(source, candidate.title) })
        this.nextList = page.next
        this.listLimit = page.incomplete
        this.list = Math.min(this.list, this.lists.length - 1 + Number(!!this.nextList))
        if (action === 'lists') return
      }
      const candidate = this.lists[this.list]!.candidate
      const page =
        action === 'more'
          ? check(await this.nextTask!(source))
          : check(
              await googleTaskItems(
                source,
                candidate ? check(await candidate.confirm(source)).list : this.initial,
                'open',
              ).load(),
            )
      if (action !== 'more') {
        this.titles = []
        this.task = 0
        this.partial = false
      }
      for (const item of page.items) if (item.value !== 'deleted') this.titles.push(clean(source, item.value.title))
      this.nextTask = page.next
      this.partial ||= page.unsupported > 0 || page.incomplete
      this.task = Math.max(0, Math.min(this.task, this.titles.length - 1 + Number(!!page.next)))
      this.shown = this.list
      this.right = action !== 'start'
    } catch {
      if (request.signal.aborted) return
      this.failed = true
      if (action === 'start') {
        this.lists = []
        this.nextList = undefined
        this.listLimit = false
      }
    } finally {
      if (this.pending === request) {
        this.pending = undefined
        if (!this.closed) this.redraw()
      }
    }
  }
  input(g: Gesture) {
    if (this.closed) return false
    const delta = g.kind === 'scrollUp' ? -1 : g.kind === 'scrollDown' ? 1 : 0
    if (g.kind === 'doubleClick') {
      if (this.pending && this.right) {
        this.pending.abort()
        this.pending = undefined
      }
      if (this.pages.length) this.pages = []
      else if (this.right) this.right = false
      else return false
      this.failed = false
    } else if (this.pending) return true
    else if (this.pages.length) this.page = Math.max(0, Math.min(this.page + delta, this.pages.length - 1))
    else if (delta && this.lists.length) {
      this.failed = false
      if (this.right)
        this.task = Math.max(0, Math.min(this.task + delta, this.titles.length - 1 + Number(!!this.nextTask)))
      else this.list = Math.max(0, Math.min(this.list + delta, this.lists.length - 1 + Number(!!this.nextList)))
    } else if (g.kind === 'click') {
      if (!this.lists.length) void this.fetch('start')
      else if (!this.right) {
        if (this.list === this.shown) this.right = true
        else void this.fetch(this.list === this.lists.length ? 'lists' : 'select')
      } else if (this.titles[this.task]) {
        this.pages = readerPages(this.titles[this.task]!)
        if (this.unsafe(this.pages.join('\n'))) this.pages = [READER.omitted]
        this.page = 0
      } else if (this.nextTask) void this.fetch('more')
    }
    return true
  }
  frame(status: string): Frame {
    if (this.pages.length)
      return {
        layout: detail,
        positionRequired: true,
        text: { main: this.pages[this.page]!, footer: 'タスク　' + pageMarker(this.page, this.pages.length), status },
        images: {},
      }
    const lists = this.lists.map((row) => row.title)
    if (this.nextList) lists.push('次のリスト')
    const tasks = this.nextTask ? [...this.titles, '次のタスク'] : this.titles
    const main = this.pending
      ? '読み込み中'
      : this.failed
        ? '取得失敗　タップで再試行'
        : this.shown !== this.list
          ? 'タップで開く'
          : tasks.length
            ? column(tasks, this.task, 'main')
            : this.partial
              ? '表示できません'
              : '未完了なし'
    const footer =
      (this.right ? 'タスク' : '全リスト') +
      '　' +
      (this.right
        ? pageMarker(this.task, Math.max(1, tasks.length))
        : pageMarker(this.list, Math.max(1, lists.length))) +
      (this.listLimit || (this.shown === this.list && this.partial) ? '　一部省略' : '') +
      '　ダブルで戻る'
    const trigger = column(lists, this.list, 'trigger')
    const body = fitBody(main)
    return {
      layout: columns,
      positionRequired: true,
      text: {
        trigger: this.unsafe(trigger) ? READER.omitted : trigger,
        main: this.unsafe(body) ? READER.omitted : body,
        footer: fitLine(footer, roleInnerWidth(columns, 'footer') - 4),
        status,
      },
      images: {},
    }
  }
}
function fitBody(value: string) {
  return value.includes('\n') ? value : fitLine(value, roleInnerWidth(columns, 'main') - 4)
}
