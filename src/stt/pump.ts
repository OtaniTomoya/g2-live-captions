import type { Packet } from './convert'
import { HeldAudio } from './handoff'
import { Turns } from './turns'
import type { PcmFrame } from './types'
export class Pump {
  readonly turns = new Turns()
  private held = new HeldAudio()
  private batch: Packet[] = []
  private releaseTo = 0
  private released = 0
  working = false
  get waiting() {
    return this.working || this.turns.full || this.turns.busy || this.batch.length > 0
  }
  get buffered() {
    return this.held.samples
  }
  accept(frames: PcmFrame[]) {
    if (this.waiting) throw Error()
    this.working = true
    this.held.add(frames)
  }
  receive(packets: Packet[], retained: number) {
    if (!this.working || !Number.isSafeInteger(retained) || retained < 0 || retained > this.held.samples) throw Error()
    this.working = false
    this.batch = packets
    this.releaseTo = this.released + this.held.samples - retained
  }
  flush(send: ((samples: Int16Array, commit: boolean) => void) & { check?: () => void }, active: () => boolean) {
    if (this.working) return
    while (this.batch.length && !this.turns.busy && active()) {
      const p = this.batch[0]!
      if (this.turns.full) return
      send.check?.()
      if (p.through > this.releaseTo) throw Error()
      const frames = this.held.release(p.through - this.released)
      this.released = p.through
      this.turns.append(p.meta, frames, p.commit)
      this.batch.shift()
      send(p.audio, p.commit)
    }
    if (active() && !this.batch.length) {
      this.held.release(this.releaseTo - this.released)
      this.released = this.releaseTo
    }
  }
  take() {
    return this.held.drain()
  }
}
