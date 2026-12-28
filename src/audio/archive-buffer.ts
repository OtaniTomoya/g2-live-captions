import { abortable } from '../llm/client'

const BLOCK = 2 * 16000
export type AudioBlock = { at: number; pcm: Int16Array }

// Copy before STT can transfer the input buffer. At most two writes plus the current block.
export class ArchiveBuffer {
  private buffer = new Int16Array(BLOCK)
  private used = 0
  private at = 0
  private pending = 0
  private closed = false
  private failed = false
  private writes = Promise.resolve()
  constructor(
    private readonly append: (block: AudioBlock, signal: AbortSignal) => Promise<void>,
    private readonly fault: () => void,
    private readonly timeout = 3000,
  ) {}
  push(frame: { at: number; samples: Int16Array }) {
    if (this.closed) return
    const { at, samples } = frame
    for (let pos = 0; pos < samples.length && !this.closed; ) {
      if (!this.used) this.at = at - Math.round((samples.length - pos) / 16)
      const n = Math.min(samples.length - pos, BLOCK - this.used)
      this.buffer.set(samples.subarray(pos, pos + n), this.used)
      pos += n
      this.used += n
      if (this.used === BLOCK) this.flush()
    }
  }
  private fail() {
    if (this.failed) return
    this.failed = true
    this.closed = true
    this.buffer.fill(0)
    this.used = 0
    this.fault()
  }
  private flush() {
    if (!this.used) return
    if (this.pending >= 2) return this.fail()
    const block = { at: this.at, pcm: this.buffer.slice(0, this.used) }
    this.buffer.fill(0)
    this.used = 0
    this.pending++
    this.writes = this.writes.then(async () => {
      try {
        if (this.failed) return
        const signal = AbortSignal.timeout(this.timeout)
        await abortable(this.append(block, signal), signal)
      } catch {
        this.fail()
      } finally {
        this.pending--
      }
    })
  }
  async stop() {
    this.closed = true
    this.flush()
    await this.writes
    return !this.failed
  }
}
