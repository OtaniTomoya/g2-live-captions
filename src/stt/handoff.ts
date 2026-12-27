import type { PcmFrame } from './types'

/** Capture samples retained by a detector worker. Advance only after an attempted
 * append or confirmed VAD discard. A BLE packet can straddle that boundary. */
export class HeldAudio {
  private frames: PcmFrame[] = []
  samples = 0
  add(batch: PcmFrame[]) {
    for (const frame of batch) {
      if (!frame.samples.length) continue
      this.frames.push(frame)
      this.samples += frame.samples.length
    }
  }
  release(count: number) {
    if (!Number.isSafeInteger(count) || count < 0 || count > this.samples) throw Error()
    this.samples -= count
    let i = 0
    while (count > 0) {
      const frame = this.frames[i]!
      if (frame.samples.length > count) {
        this.frames[i] = { ...frame, samples: frame.samples.subarray(count) }
        break
      }
      count -= frame.samples.length
      i++
    }
    this.frames.splice(0, i)
    return i
  }
  drain() {
    const batch = this.frames
    this.frames = []
    this.samples = 0
    return batch
  }
}
