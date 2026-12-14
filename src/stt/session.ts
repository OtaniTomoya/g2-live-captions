import type { SttEngine, SttEvent } from './types'

type Stoppable = Pick<SttEngine, 'stop'>
type Emit = (event: SttEvent) => void

// Convert even a synchronous throw into a rejection so both stops always begin.
async function stop(resource: Stoppable | null) {
  await resource?.stop()
}

/** One controller's recognition connection and pending starts (SPEC §10, §16). */
export class SttSession {
  private engine: SttEngine | null = null
  private generation = 0
  private closing: Promise<void> = Promise.resolve()

  constructor(private readonly emit: Emit) {}

  get current(): SttEngine | null {
    return this.engine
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

  stop(mic: Stoppable | null = null): Promise<void> {
    this.generation++
    return this.disconnect(mic)
  }

  private async disconnect(mic: Stoppable | null): Promise<void> {
    const engine = this.engine
    this.engine = null
    if (!mic && !engine) return this.closing
    // Stop both at once. Even a failure must not free the mic gate early.
    const closed = Promise.allSettled([this.closing, stop(mic), stop(engine)])
    this.closing = closed.then(() => {})
    for (const result of await closed) {
      if (result.status === 'rejected') throw result.reason
    }
  }
}
