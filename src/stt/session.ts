import type { SttEngine, SttEvent, SttTail } from './types'

type Stoppable = Pick<SttEngine, 'stop'>
type Tail = (lines: SttTail | undefined) => void
type Emit = (event: SttEvent) => void

// Convert even a synchronous throw into a rejection so both stops always begin.
async function stop(resource: Stoppable | null) {
  await resource?.stop()
}

/** One controller's recognition connection and pending starts (SPEC §10, §16). */
export class SttSession {
  private engine: SttEngine | null = null
  private generation = 0
  private finishing: SttEngine | null = null
  private closing: Promise<void> = Promise.resolve()
  private captureStop: Promise<void> | null = null

  constructor(private readonly emit: Emit) {}

  get current(): SttEngine | null {
    return this.engine
  }

  /** Includes the first shutdown attempt as well as any later close retry. */
  get stopping(): Promise<void> | null {
    return this.captureStop
  }

  flushStable() {
    const f = this.engine?.takeFinal?.()
    if (f) this.emit({ ...f, type: 'final' })
  }

  async start(create: (emit: Emit) => SttEngine): Promise<SttEngine | undefined> {
    const gen = ++this.generation
    await this.disconnect(null)
    if (gen !== this.generation) return
    const engine = create((event) => {
      if (gen === this.generation) this.emit(event)
    })
    this.engine = engine
    await engine.start()
    return engine
  }

  get finishingLocal() {
    return !!this.finishing
  }
  cancelFinish() {
    if (this.finishing) void stop(this.finishing).catch(() => {})
  }
  stop(mic: Stoppable | null = null, tail?: Tail): Promise<void> {
    this.generation++
    if (!tail) this.cancelFinish()
    if (!mic) return this.disconnect(null)
    // Each controller owns one mic. Repeated stops join the same close instead of aborting it.
    this.captureStop ??= this.disconnect(mic, tail).finally(() => {
      this.captureStop = null
    })
    return this.captureStop
  }

  private async finish(engine: SttEngine | null, tail?: Tail) {
    if (!engine?.finish || !tail) return
    this.finishing = engine
    try {
      tail(await engine.finish().catch(() => undefined))
    } finally {
      this.finishing = null
      await stop(engine)
    }
  }

  private async disconnect(mic: Stoppable | null, tail?: Tail): Promise<void> {
    const engine = this.engine
    this.engine = null
    if (!mic && !engine) return this.closing
    // Stop both at once. Even a failure must not free the mic gate early.
    const closed = Promise.allSettled([
      this.closing,
      stop(mic),
      engine?.finish && tail ? this.finish(engine, tail) : stop(engine),
    ])
    this.closing = closed.then(() => {})
    for (const result of await closed) {
      if (result.status === 'rejected') throw result.reason
    }
  }
}
