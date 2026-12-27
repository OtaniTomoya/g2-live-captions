import type { Settings } from '../config'
import { agentBitmap } from '../glasses/aperture'
import type { Frame } from '../glasses/frame'
import type { Gesture } from '../glasses/input'
import { agentLayout, roleInnerWidth } from '../glasses/layout'
import { readerPages, readerText } from '../glasses/reader-text'
import { bracketLabel } from '../glasses/strings'
import { fitLine, fits, lineWidth, pageMarker, unsafeTranscript, webAnswerText, withoutWebLinks } from '../glasses/text'
export const agentLink =
  /[a-z][\w+.-]*:\/\/|\b(?:https?|wss?|ftp|mailto|tel|sms|data|javascript|file|blob):|www\.|\b[\w-]+\.(?!js\b)[a-z]{2,}\b/i

export function printableAnswer(value: string, settings: Settings, label = false) {
  const plain = label ? value : webAnswerText(value, [])
  // Bare hosts and filenames can look identical. Keep the surrounding outcome.
  const visible = withoutWebLinks(readerText(plain), [])
    .replace(
      /((?:\d{1,3}\.){3}\d{1,3}|\[[a-f\d]{0,4}:[a-f\d:.]{1,40}\])(?::\d{1,5})?(?:[/?#][^\s。、！？「」『』【】（）〈〉《》]*)?/gi,
      (match, host: string) => (URL.canParse('https://' + host) ? '' : match),
    )
    .trim()
    .replace(/\b(?:[\w-]+\.)+(?!js\b)[a-z]{2,}\b/gi, '（省略）')
  return visible &&
    plain &&
    !unsafeTranscript(value, settings) &&
    !unsafeTranscript(plain, settings) &&
    !unsafeTranscript(visible, settings) &&
    !agentLink.test(visible)
    ? visible
    : ''
}

export function agentLabel(value: string, settings: Settings) {
  return printableAnswer(value, settings, true).replace(/\s+/g, ' ')
}

const layout = agentLayout()
const width = roleInnerWidth(layout, 'footer')
export function agentPages(settings: Settings, id: string, answer: string, origin: 'phone' | 'lens' = 'phone') {
  const index = settings.agents.findIndex((a) => a.id === id)
  const agent = settings.agents[index]
  if (!agent || (origin === 'phone' && settings.privateMode)) return []
  const visible = printableAnswer(answer, settings)
  const label = agentLabel(agent.label, settings)
  if (!visible || !label) return []
  const pages = readerPages(visible)
  const suffix = origin === 'lens' ? '　2回タップ 閉じる' : ''
  const frames = pages.map((main, i) => {
    const prefix = pageMarker(i, pages.length) + ' '
    const name = fitLine('接続' + (index + 1) + ' ' + label, width - lineWidth(prefix + bracketLabel('') + suffix))
    return { main, footer: prefix + bracketLabel(name) + suffix }
  })
  if (
    unsafeTranscript(pages.join('\n'), settings) ||
    frames.some(({ main, footer }) => !fits(footer, width) || unsafeTranscript(main + '\n' + footer, settings))
  )
    return []
  return frames
}

export class AgentReader {
  readonly sessionId = undefined
  private index = 0
  private timer: ReturnType<typeof setTimeout>
  constructor(
    private pages: ReturnType<typeof agentPages>,
    private show: (frame: Frame) => void,
    private exit: () => void,
  ) {
    this.timer = setTimeout(exit, 60000)
  }
  settingsChanged() {
    this.exit()
  }
  input(g: Gesture) {
    if (!this.pages.length) return
    if (g.kind === 'longPress' || g.kind === 'doubleClick') return this.exit()
    if (g.kind !== 'scrollUp' && g.kind !== 'scrollDown') return
    const next = this.index + (g.kind === 'scrollDown' ? 1 : -1)
    if (!this.pages[next]) return
    clearTimeout(this.timer)
    this.timer = setTimeout(this.exit, 60000)
    this.index = next
    this.draw()
  }
  draw() {
    const text = this.pages[this.index]
    if (!text) return
    this.show({ layout, text, images: { icon: agentBitmap } })
  }
  dispose() {
    clearTimeout(this.timer)
    this.pages = []
  }
}
