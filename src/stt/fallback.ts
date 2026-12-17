import { PcmQueue } from '../audio/input'
import { type PcmFrame, STT_REASON, type SttEngine, type SttEvent, type SttStatus, type SttTail } from './types'

type Emit = (event: SttEvent) => void
type Create = (emit: Emit) => SttEngine
type Local = SttEngine & { finish(): Promise<SttTail | undefined> }

/** §117. The two provider SDKs retain their own retry budgets. Only unsent frames change hands. */
export class FallbackStt implements SttEngine {
  private readonly cloud: SttEngine
  private local: Local | undefined
  private pending = new PcmQueue(5 * 16000)
  private status: SttStatus = { kind: 'connecting' }
  private ready = false
  private active = false
  private ended = false
  private offline = false
  private retried = false
  private timer?: ReturnType<typeof setTimeout>
  private drain: undefined | Promise<SttTail | undefined>
  private interrupted = false
  private lost = 0
  private failed = false

  constructor(
    create: Create,
    private createLocal: (emit: Emit) => Local,
    private emit: Emit,
  ) {
    this.cloud = create((e) => this.receive(e))
  }
  get droppedFrames() {
    return this.lost + this.cloud.droppedFrames + this.pending.dropped + (this.local?.droppedFrames ?? 0)
  }
  takeFinal() {
    return this.cloud.takeFinal?.()
  }
  private report(status: SttStatus) {
    if (this.active) this.emit({ type: 'status', status })
  }
  private update() {
    if (this.failed) return this.report({ kind: 'error', reason: STT_REASON.local })
    if (!this.local) return this.report(this.status)
    const fallback = this.drain ? 'returning' : this.ready ? 'active' : 'loading'
    this.report(
      this.status.kind === 'gaveUp'
        ? { ...this.status, fallback }
        : {
            kind: 'reconnecting',
            failedCycles: this.status.kind === 'reconnecting' ? this.status.failedCycles : 0,
            fallback,
          },
    )
  }
  private receive(e: SttEvent) {
    if (!this.active) return
    if (e.type !== 'status') {
      if (!this.local && !this.failed) {
        if (e.type === 'results') this.retried = false
        this.emit(e)
      }
      return
    }
    this.status = e.status
    switch (e.status.kind) {
      case 'listening':
        clearTimeout(this.timer)
        if (this.offline) return this.fallback()
        if (this.local) return this.resume()
        this.failed = false
        this.update()
        this.flush()
        return
      case 'gaveUp':
      case 'reconnecting':
        return this.fallback()
      case 'error':
        clearTimeout(this.timer)
        this.pending.clear()
        this.release()
        this.failed = false
        return this.update()
      case 'connecting':
        return this.update()
      case 'idle':
        return
    }
  }
  private release() {
    const local = this.local
    this.local = undefined
    this.drain = undefined
    this.ready = false
    if (local) {
      this.lost += local.droppedFrames
      void local.stop()
    }
  }
  private fallback() {
    clearTimeout(this.timer)
    if (this.drain) this.interrupted = true
    if (!this.local && !this.failed) {
      const stable = this.cloud.takeFinal?.()
      if (stable) this.emit({ ...stable, type: 'final' })
      if (!this.active) return
      const local = this.createLocal((e) => {
        if (!this.active || local !== this.local) return
        if (e.type !== 'status') return this.emit(e)
        if (e.status.kind === 'error') {
          if (this.drain) return
          this.failed = true
          this.release()
        } else this.ready = e.status.kind === 'listening'
        this.update()
      })
      this.local = local
      void local.start()
    }
    this.update()
    this.transfer()
    if (!this.drain) this.flush()
  }
  private transfer() {
    for (const f of this.cloud.takeUnsent?.() ?? []) this.push(f)
  }
  private flush() {
    for (const f of this.pending.drain()) this.push(f)
  }
  private resume() {
    const local = this.local
    if (!local || this.drain) return
    this.interrupted = false
    this.drain = local.finish()
    this.update()
    void this.drain.then((tail) => {
      if (!this.active || local !== this.local) return
      this.release()
      for (const line of tail?.lines ?? []) {
        if (!this.active) return
        this.emit({ ...line, type: 'final' })
        if (this.active) this.emit({ type: 'utteranceEnd', at: line.endMs })
      }
      if (!this.active) return
      if (this.status.kind !== 'listening' || this.offline) this.fallback()
      else if (this.interrupted && this.pending.length) {
        this.fallback()
        this.resume()
      } else {
        this.update()
        this.flush()
      }
      if ((!tail || tail.incomplete) && !this.local && !this.failed) this.report({ ...this.status, fallback: 'lost' })
    })
  }
  private disconnect = () => {
    if (!this.active || this.status.kind === 'error') return
    this.offline = true
    this.fallback()
  }
  private reconnect = () => {
    if (!this.active || this.status.kind === 'error') return
    this.offline = false
    if (this.status.kind === 'gaveUp' && !this.retried) {
      this.retried = true
      void this.cloud.restart()
    } else if (this.status.kind === 'listening') this.receive({ type: 'status', status: this.status })
  }
  async start() {
    if (this.active || this.ended) return
    this.active = true
    globalThis.addEventListener?.('offline', this.disconnect)
    globalThis.addEventListener?.('online', this.reconnect)
    this.timer = setTimeout(() => this.fallback(), 2000)
    if (globalThis.navigator?.onLine === false) this.disconnect()
    await this.cloud.start()
  }
  async restart() {
    if (!this.active) return
    this.retried = false
    this.failed = false
    this.offline = globalThis.navigator?.onLine === false
    clearTimeout(this.timer)
    if (!this.local) this.timer = setTimeout(() => this.fallback(), 2000)
    await this.cloud.restart()
  }
  push(frame: PcmFrame) {
    if (!this.active || !frame.samples.length) return
    if (this.failed) {
      this.lost++
      return
    }
    if (this.drain || (!this.local && this.status.kind === 'connecting')) {
      const n = this.pending.dropped
      this.pending.push(frame)
      if (n !== this.pending.dropped && n === 0)
        this.report({ kind: 'reconnecting', failedCycles: 0, fallback: 'lost' })
    } else if (this.local) this.local.push(frame)
    else if (this.status.kind === 'listening') {
      this.cloud.push(frame)
      if (this.local) this.transfer()
    }
  }
  private detach() {
    this.active = false
    this.ended = true
    clearTimeout(this.timer)
    globalThis.removeEventListener?.('offline', this.disconnect)
    globalThis.removeEventListener?.('online', this.reconnect)
  }
  get finish() {
    return this.local || this.pending.length ? () => this.finishLocal() : undefined
  }
  private async finishLocal(): Promise<SttTail | undefined> {
    const deadline = Date.now() + 30000
    this.detach()
    void this.cloud.stop()
    const local = this.local
    const tail = local ? await (this.drain ?? local.finish()) : { lines: [], incomplete: false }
    if (this.local !== local || !this.pending.length) return tail
    this.release()
    const last = this.createLocal(() => {})
    this.local = last
    await last.start()
    for (const f of this.pending.drain()) last.push(f)
    const timer = setTimeout(() => void last.stop(), Math.max(0, deadline - Date.now()))
    const extra = await last.finish().finally(() => clearTimeout(timer))
    return {
      lines: [...(tail?.lines ?? []), ...(extra?.lines ?? [])],
      incomplete: !tail || !extra || tail.incomplete || extra.incomplete,
    }
  }
  async stop() {
    this.detach()
    this.release()
    this.pending.clear()
    await this.cloud.stop()
  }
}
