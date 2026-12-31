import type { Settings } from './config'
import { captionText, fitLine, fits, headLines, stripMarkdown, unsafeTranscript, wrapLines } from './glasses/text'
import type { Recap } from './recap'
import { compareTasks, type TaskRow, taskFields } from './tasks'

const width = 300
export function dashboardBrief(
  settings: Settings,
  now: number,
  tasks: readonly TaskRow[] | null,
  recap: Pick<Recap, 'points' | 'incomplete' | 'interrupted'> | null | undefined,
  start?: number | null,
) {
  if (settings.privateMode || !Number.isSafeInteger(now) || !Number.isFinite(new Date(now).getTime())) throw Error()
  const timestamp = new Intl.DateTimeFormat('ja-JP', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
  const lines = [timestamp.format(now) + ' 時点']
  if (start !== undefined) {
    const clock = new Intl.DateTimeFormat('ja-JP', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    lines.push('次の予定 ' + (start === null ? '未表示' : clock.format(start)))
  }
  function clean(input: string) {
    if (!input.trim() || input.length > 6000 || unsafeTranscript(input, settings)) return '非表示'
    const visible = captionText(stripMarkdown(input))
      .replace(/[\s\p{Cf}]+/gu, ' ')
      .trim()
    if (!visible || unsafeTranscript(visible, settings)) return '非表示'
    return visible
  }
  if (tasks !== null) {
    const open = tasks.filter((row) => row.status === 'open')
    if (open.some((row) => !taskFields.shape.due.safeParse(row.due).success)) throw Error()
    open.sort(compareTasks)
    lines.push('やること ' + open.length + '件')
    const year = new Date(now).getFullYear().toString()
    for (const row of open.slice(0, 2))
      lines.push(
        fitLine(
          (row.urgent ? '! ' : '') +
            (row.due ? (row.due.startsWith(year + '-') ? row.due.slice(5) : row.due) + ' ' : '') +
            clean(row.title),
          width,
        ),
      )
  }
  if (recap !== undefined) {
    const overview = recap?.points.find((p) => p.kind === 'overview') ?? recap?.points.find((p) => p.kind === 'key')
    lines.push(recap?.incomplete || recap?.interrupted ? '要約（一部）' : '要約')
    lines.push(...headLines(wrapLines(overview ? clean(overview.text) : '概要なし', width), 2, width))
  }
  const text = lines.join('\n')
  if (
    lines.length < 2 ||
    lines.length > 8 ||
    lines.some((line) => !fits(line, width)) ||
    new TextEncoder().encode(text).length > 512 ||
    unsafeTranscript(text, settings)
  )
    throw Error()
  return text
}
