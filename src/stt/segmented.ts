import { PcmQueue } from '../audio/input'
import type { SttRecord } from '../config'
import { exhausted, initialBudget, msUntilDeadline, onCycleEnd } from './budget'
import type { SttTuning } from './deepgram'

import type { Fault } from './realtime-socket'
import {
  type PcmFrame,
  STT_REASON,
  type SttEngine,
  type SttEvent,
  type SttStatus,
  type SttTail,
  type SttText,
} from './types'

export abstract class SegmentedStt implements SttEngine {
  protected queue = new PcmQueue()
  protected budget = initialBudget
  protected cycle: AbortController | undefined
  protected retry: ReturnType<typeof setTimeout> | undefined
  protected running = false
  protected drain: (() => void) | undefined
  protected interrupt: (() => void) | undefined
  protected finishing: { lines: SttText[]; done: (tail?: SttTail) => void } | undefined
  constructor(
    protected record: SttRecord,
    protected emit: (e: SttEvent) => void,
    protected tuning: SttTuning,
  ) {}
  get droppedFrames() {
    return this.queue.dropped
  }
  takeUnsent() {
    this.interrupt?.()
    return this.queue.drain()
  }
  push(frame: PcmFrame) {
    if (!this.running || this.finishing || !frame.samples.length) return
    this.queue.push(frame)
    this.drain?.()
  }
  protected status(status: SttStatus) {
    this.emit({ type: 'status', status })
  }
  async start() {
    if (this.running) return
    this.running = true
    this.budget = initialBudget
    this.status({ kind: 'connecting' })
    this.open()
  }
  protected close() {
    clearTimeout(this.retry)
    this.drain = this.interrupt = undefined
    this.cycle?.abort()
    this.cycle = undefined
  }
  finishDictation(): Promise<SttTail | undefined> {
    if (!this.running || this.finishing) return Promise.resolve(undefined)
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.shutdown(), 15000)
      this.finishing = {
        lines: [],
        done: (tail) => {
          clearTimeout(timer)
          this.finishing = undefined
          resolve(tail)
        },
      }
      this.drain?.()
    })
  }
  protected shutdown() {
    this.finishing?.done()
    this.running = false
    this.close()
    this.queue.clear()
  }
  async stop() {
    this.shutdown()
    this.status({ kind: 'idle' })
  }
  async restart() {
    this.shutdown()
    await this.start()
  }
  protected giveUp() {
    this.finishing?.done()
    this.running = false
    this.close()
    this.status({ kind: 'gaveUp', reason: STT_REASON.gaveUp })
    this.queue.dropped += this.queue.length
    this.queue.clear()
  }

  protected abstract open(): void
  protected recover(fault: Fault | 'storage') {
    if (fault === 'storage' || fault === 'auth' || fault === 'config' || fault === 'quota') {
      this.queue.dropped += this.queue.length
      this.shutdown()
      this.status({
        kind: 'error',
        reason:
          fault === 'storage'
            ? STT_REASON.storage
            : fault === 'auth'
              ? STT_REASON.keyNeeded
              : fault === 'quota'
                ? STT_REASON.quota
                : STT_REASON.badEndpoint,
      })
      return
    }
    const now = performance.now()
    this.budget = onCycleEnd(this.budget, now)
    if (exhausted(this.budget, now)) return this.giveUp()
    const { failedCycles } = this.budget
    this.retry = setTimeout(
      () => this.open(),
      Math.min(500 * 2 ** failedCycles, msUntilDeadline(this.budget, now) ?? 60000),
    )
    this.status({ kind: 'reconnecting', failedCycles, cause: fault })
  }
}
