import type { SttText } from './types'

type Capture = Omit<SttText, 'text'> & { capped?: true }
type Turn = {
  meta: Capture
  id?: string
  early?: string
  final?: string
  partial: string
  sent: boolean
  frames: number
}
export class Turns {
  private pending: Turn[] = []
  private recent = new Set<string>()
  get pendingResult() {
    return this.pending.length > 0
  }
  get dropped() {
    return this.pending.reduce((sum, p) => sum + (p.final === undefined ? p.frames : 0), 0)
  }
  get busy() {
    return !!this.pending.find((t) => t.sent && !t.id)
  }
  get full() {
    return this.pending.length >= 8 && !!this.pending.at(-1)?.sent
  }
  append(meta: Capture, frames: number, commit: boolean) {
    let t = this.pending.at(-1)
    if (!t || t.sent) {
      this.begin(meta, 0)
      t = this.pending.at(-1)!
    }
    t.meta = meta
    t.frames += frames
    if (commit) this.commit(meta, t.frames)
  }
  begin(meta: Capture, frames: number) {
    if (this.pending.length >= 8 || this.pending.some((t) => !t.id)) throw Error()
    this.pending.push({ meta, partial: '', sent: false, frames })
  }
  commit(meta: Capture, frames: number) {
    const t = this.pending.at(-1)
    if (!t || t.sent) throw Error()
    t.meta = meta
    t.frames = frames
    t.sent = true
  }
  get preview(): SttText | undefined {
    const t = this.pending[0]
    if (!t?.partial) return undefined
    const { capped: _capped, ...meta } = t.meta
    return { ...meta, text: t.partial }
  }
  delta(id: string, fragment: string) {
    if (typeof id !== 'string' || !id || id.length > 256 || typeof fragment !== 'string') throw Error()
    const t = this.pending.find((t) => t.id === id) ?? (!this.recent.has(id) && this.pending.find((t) => !t.id))
    if (!t || t.final !== undefined || (t.early && t.early !== id) || fragment.length > 16384 - t.partial.length)
      throw Error()
    if (!t.id) t.early = id
    t.partial += fragment
    return t === this.pending[0] ? this.preview : undefined
  }
  ack(id: string) {
    const t = this.pending.find((t) => !t.id)
    if (
      !t?.sent ||
      typeof id !== 'string' ||
      (t.early && t.early !== id) ||
      !id ||
      id.length > 256 ||
      this.recent.has(id)
    )
      throw Error()
    t.id = id
    this.recent.add(id)
    if (this.recent.size > 64) this.recent.delete(this.recent.values().next().value!)
  }
  salvage() {
    this.pending = this.pending.filter((t) => t.final !== undefined)
    return this.ready()
  }
  complete(id: string, text: string) {
    const t = this.pending.find((t) => t.id === id)
    if (!id || !t?.sent || typeof text !== 'string' || text.length > 16384 || t.final !== undefined) throw Error()
    t.final = text
    return this.ready()
  }
  private ready() {
    const ready: (Capture & { text: string })[] = []
    while (this.pending[0]?.final !== undefined) {
      const first = this.pending.shift()!
      ready.push({ ...first.meta, text: first.final! })
    }
    return ready
  }
}
