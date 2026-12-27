import type { Frame } from './frame'
import type { Gesture } from './input'
import { hubTaskLayout, roleInnerWidth } from './layout'
import english from './ring-english.txt?raw'
import { fitLine, sanitizeGlyphs } from './text'

const groups = ['abcdefghi', 'jklmnopqr', 'stuvwxyz']
const vocabulary = new Map<string, { exact: string[]; longer: string[] }>()
function lookup(keys: string) {
  if (!vocabulary.size) {
    for (const word of english.trim().split('\n')) {
      let key = ''
      for (const ch of word) {
        key += groups.findIndex((group) => group.includes(ch))
        let entry = vocabulary.get(key)
        if (!entry) {
          entry = { exact: [], longer: [] }
          vocabulary.set(key, entry)
        }
        if (key.length === word.length) entry.exact.push(word)
        else if (entry.longer.length < 5) entry.longer.push(word)
      }
    }
  }
  const hit = vocabulary.get(keys)
  return hit ? [...hit.exact, ...hit.longer] : []
}
interface Options {
  show: (frame: Frame) => void
  ready: (stableMs: number) => boolean
  safe: (s: string) => boolean
  close: () => void
  review: (s: string) => void
}
const layout = hubTaskLayout()
const spell = '一文字ずつ入力'
const review = '内容を確認'
const done = '単語を確定'
export class RingInput {
  private tokens: string[] = []
  private keys = ''
  private letters = ''
  private spelling = false
  private tools = false
  private cursor = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  private disposed = false
  constructor(private d: Options) {}
  private get draft() {
    return this.tokens.join(' ').replace(/ ([.,?!])/g, '$1')
  }
  private get full() {
    return this.draft.length + (this.tokens.length ? 1 : 0) + this.letters.length >= 400
  }
  private allowed(token: string) {
    const full = [...this.tokens, token].join(' ').replace(/ ([.,?!])/g, '$1')
    return full.length <= 400 && this.d.safe(token) && this.d.safe(full)
  }
  private choices() {
    if (this.tools)
      return this.tokens.length
        ? [review, ...(this.full ? [] : [spell]), ...['.', ',', '?', '!'].filter((t) => this.allowed(t))]
        : [spell]
    if (!this.keys) return this.spelling && this.letters ? [done] : []
    const matches = this.spelling ? [...groups[Number(this.keys)]!] : lookup(this.keys)
    return matches.filter((v) => this.d.safe(v) && this.allowed(this.letters + v))
  }
  draw() {
    if (this.disposed) return
    const choices = this.choices()
    const pick = choices[this.cursor]
    const body = [
      this.draft.slice(-22) || '文字入力',
      this.tools ? '道具' : this.spelling ? 'つづり ' + this.letters.slice(-17) : '上 A-I　タップ J-R　下 S-Z',
    ]
    if (this.keys && !this.spelling) {
      const sequence = [...this.keys].map((k) => ['上', '押', '下'][Number(k)]).join('')
      body.push(
        (this.keys.length === 32 ? '上限 ' : '') +
          this.keys.length +
          '/32　' +
          (sequence.length > 12 ? '…' : '') +
          sequence.slice(-12),
      )
    }
    if (pick) {
      body.push(this.cursor + 1 + '/' + choices.length + '　' + pick)
      body.push(...choices.slice(this.cursor + 1, this.cursor + 1 + (7 - body.length)))
    } else if (this.keys) body.push(this.spelling ? '候補なし　2回タップで戻る' : '候補なし　長押しで一文字ずつ入力')
    else if (this.full) body.push('単語の上限　長押しで道具')
    else body.push(this.spelling ? '上 A-I　タップ J-R　下 S-Z' : '長押しで道具を開く')
    const line = (s: string) => fitLine(sanitizeGlyphs(s), roleInnerWidth(layout, 'main'))
    this.d.show({
      layout,
      positionRequired: true,
      images: {},
      text: {
        main: body.map(line).join('\n'),
        footer: '2回タップ 戻る　' + this.draft.length + '/400',
        status: this.tools
          ? '上下 選択　タップ 決定'
          : this.timer !== undefined
            ? '離して選択'
            : this.keys
              ? '長押しで選択'
              : this.spelling
                ? this.letters
                  ? '長押しで単語を確定'
                  : '文字の組を選択'
                : '長押し 道具',
      },
    })
  }
  private cancel() {
    clearTimeout(this.timer)
    this.timer = undefined
  }
  dispose() {
    this.cancel()
    this.disposed = true
    this.tokens = []
    this.letters = this.keys = ''
  }
  private deadline = 0
  private hold() {
    if (this.spelling && !this.keys && !this.letters) return
    this.deadline = performance.now() + 45000
    const n = this.choices().length
    const step = () => {
      if (n < 2 || performance.now() >= this.deadline) {
        this.cancel()
        return this.draw()
      }
      if (!this.d.ready(550)) {
        this.timer = setTimeout(step, 100)
        return
      }
      this.cursor = (this.cursor + 1) % n
      this.timer = setTimeout(step, 700)
      this.draw()
    }
    this.timer = setTimeout(step, n < 2 ? 45000 : 700)
    this.draw()
  }
  release() {
    if (this.timer === undefined) return
    this.cancel()
    if (performance.now() >= this.deadline || !this.d.ready(180)) return this.draw()
    const v = this.choices()[this.cursor]
    if (!this.keys && !this.spelling) this.tools = true
    else if (!v && !this.spelling) {
      this.keys = ''
      this.spelling = true
    } else if (v === done) {
      this.tokens.push(this.letters)
      this.letters = ''
      this.spelling = false
    } else if (v) {
      if (this.spelling) this.letters += v
      else this.tokens.push(v)
      this.keys = ''
    }
    this.cursor = 0
    this.draw()
  }
  input(g: Gesture) {
    if (this.disposed) return
    if (this.timer !== undefined && performance.now() >= this.deadline) this.cancel()
    if (g.kind === 'doubleClick') {
      if (this.timer !== undefined) this.cancel()
      else if (this.tools) this.tools = false
      else if (this.keys) this.keys = this.keys.slice(0, -1)
      else if (this.letters) this.letters = this.letters.slice(0, -1)
      else if (this.spelling) this.spelling = false
      else if (this.tokens.length) this.tokens.pop()
      else return this.d.close()
    } else if (this.timer !== undefined) return
    else if (this.tools) {
      const options = this.choices()
      if (g.kind === 'longPress' || !this.d.ready(180)) return
      if (g.kind !== 'click') {
        this.cursor = (this.cursor + (g.kind === 'scrollUp' ? -1 : 1) + options.length) % options.length
        return this.draw()
      }
      const item = options[this.cursor]!
      this.tools = false
      this.cursor = 0
      if (item === review) return this.d.review(this.draft)
      if (item === spell) this.spelling = true
      else this.tokens.push(item)
    } else if (g.kind === 'longPress') return this.hold()
    else {
      if (this.full || this.keys.length >= (this.spelling ? 1 : 32)) return
      this.keys += g.kind === 'scrollUp' ? '0' : g.kind === 'click' ? '1' : '2'
    }
    this.cursor = 0
    this.draw()
  }
}
