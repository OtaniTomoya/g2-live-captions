import type { Chunk } from './gemini-segments'
import { HeldAudio } from './handoff'
import type { PcmFrame } from './types'

/** One worker batch at a time. Keep originals through WAV encoding and daily
 * reservation. The guarded HTTP fetch hands ownership to the network. */
export class SpeechBatch {
  private held = new HeldAudio()
  private cursor = 0
  private inFlight = 0
  private closed = false
  private working = false
  get busy() {
    return this.working
  }
  get buffered() {
    return this.held.samples
  }
  get lost() {
    return this.inFlight
  }
  begin(frames: PcmFrame[]) {
    if (this.working || this.closed) throw Error()
    this.working = true
    this.held.add(frames)
  }
  private release(end: number) {
    if (this.closed) throw Error()
    const frames = this.held.release(end - this.cursor)
    this.cursor = end
    return frames
  }
  async consume<T>(
    batch: { chunks: Chunk[]; releaseTo: number },
    send: (chunk: Chunk, dispatch: () => void) => Promise<T>,
    publish: (chunk: Chunk, result: T) => void,
  ) {
    if (!this.working || batch.releaseTo > this.cursor + this.buffered) throw Error()
    for (const chunk of batch.chunks) {
      if (chunk.through > batch.releaseTo || chunk.through - chunk.from !== chunk.audio.length || !chunk.audio.length)
        throw Error()
      this.release(chunk.from)
      const result = await send(chunk, () => {
        if (this.inFlight) throw Error()
        this.inFlight = Math.max(1, this.release(chunk.through))
      })
      if (this.closed || !this.inFlight) throw Error()
      this.inFlight = 0
      publish(chunk, result)
    }
    this.release(batch.releaseTo)
    this.working = false
  }
  close() {
    this.closed = true
    return this.held.drain()
  }
}
