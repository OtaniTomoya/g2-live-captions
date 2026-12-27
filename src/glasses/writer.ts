/**
 * Lens write pacing (SPEC §5.6, I-038). One lane per text container, one shared lane for all
 * image containers:
 * - latest value wins (older pending values for a key are coalesced away);
 * - at most one send in flight per lane, and sends start ≥ `minIntervalMs` apart;
 * - unchanged content (equal to what the device already has) is never sent;
 * - failures are counted per key across superseding values and reset only by a success; the
 *   failed value is retried once if nothing newer is pending; the 2nd consecutive failure calls
 *   `onError(key)` once, and the next success for that key calls `onRecover(key)`;
 * - `pause()` + `settled()` let the renderer rebuild the page with no write in flight;
 * - `dispose()` cancels timers and drops pending values.
 */

export interface Clock {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export const systemClock: Clock = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
}

export interface LaneOptions<V> {
  readonly minIntervalMs: number
  send(key: string, value: V): Promise<boolean>
  equals(a: V, b: V): boolean
  onError?(key: string, value: V): void
  onRecover?(key: string): void
  readonly clock?: Clock
}

interface Pending<V> {
  readonly retract?: (() => void) | undefined
  readonly value: V
}

/** Consecutive failures for one key before `onError`. */
export const FAILS_BEFORE_ERROR = 2

export class WriteLane<V> {
  private readonly pending = new Map<string, Pending<V>>()
  private readonly known = new Map<string, V>()
  private readonly failed = new Set<string>()
  private readonly fails = new Map<string, number>()
  private inFlight: { key: string; value: V } | null = null
  private acknowledgedAt = Number.NEGATIVE_INFINITY
  private lastSendAt = Number.NEGATIVE_INFINITY
  private timer: unknown = null
  private paused = false
  private disposed = false
  private waiters: (() => void)[] = []
  private readonly clock: Clock

  constructor(private readonly o: LaneOptions<V>) {
    this.clock = o.clock ?? systemClock
  }

  /** Desired content for `key`; sent when the lane is free and the interval has passed. */
  set(key: string, value: V, retract?: () => void): void {
    if (this.disposed) return
    const ref = this.inFlight?.key === key ? this.inFlight.value : this.known.get(key)
    if (ref !== undefined && this.o.equals(ref, value)) {
      this.pending.delete(key)
      return
    }
    // Re-insert so keys of a shared lane are served in arrival order.
    this.pending.delete(key)
    this.pending.set(key, { value, retract })
    this.schedule()
  }

  /** The device now shows `value` for `key` (e.g. sent inside a rebuild payload). */
  markKnown(key: string, value: V): void {
    this.acknowledgedAt = this.clock.now()
    this.known.set(key, value)
    // Delivered successfully by other means: counts as a successful write for this key.
    this.fails.delete(key)
    if (this.failed.delete(key)) this.o.onRecover?.(key)
    const p = this.pending.get(key)
    if (p && this.o.equals(p.value, value)) this.pending.delete(key)
  }

  /** Forget what the device shows (e.g. images after a rebuild); the next set() always sends. */
  forget(key?: string): void {
    if (key === undefined) this.known.clear()
    else this.known.delete(key)
  }

  /** Forget a removed container, or every container when another view replaced the page. */
  clearFailed(key?: string): void {
    if (key === undefined) {
      this.fails.clear()
      this.failed.clear()
      return
    }
    this.fails.delete(key)
    this.failed.delete(key)
  }

  /** Drop pending values (keys no longer on the page). */
  dropPending(keep?: (key: string) => boolean): void {
    for (const k of [...this.pending.keys()]) if (!keep?.(k)) this.pending.delete(k)
  }

  pause(): void {
    this.paused = true
    this.clearTimer()
  }

  resume(): void {
    this.paused = false
    this.schedule()
  }

  /** Resolves once no send is in flight (pending values may remain while paused). */
  settled(): Promise<void> {
    if (this.inFlight === null) return Promise.resolve()
    return new Promise((r) => this.waiters.push(r))
  }

  get busy(): boolean {
    return this.inFlight !== null || this.pending.size > 0
  }

  /** The last acknowledged value still matches and no later write for the key can replace it. */
  isDelivered(key: string, value: V, stableMs = 0): boolean {
    if (stableMs > 0 && this.clock.now() - this.acknowledgedAt < stableMs) return false
    const known = this.known.get(key)
    return (
      !this.disposed &&
      this.inFlight?.key !== key &&
      !this.pending.has(key) &&
      known !== undefined &&
      this.o.equals(known, value)
    )
  }

  dispose(): void {
    this.disposed = true
    this.clearTimer()
    this.pending.clear()
    this.wake()
  }

  private clearTimer(): void {
    if (this.timer !== null) this.clock.clearTimeout(this.timer)
    this.timer = null
  }

  private wake(): void {
    const w = this.waiters
    this.waiters = []
    for (const r of w) r()
  }

  private delay(): number {
    if (!this.o.minIntervalMs) return 0
    return Math.max(0, this.lastSendAt + this.o.minIntervalMs - this.clock.now())
  }
  private schedule(): void {
    if (this.disposed || this.paused || this.inFlight !== null || this.timer !== null) return
    if (this.pending.size === 0) return
    const wait = this.delay()
    this.timer = this.clock.setTimeout(() => {
      this.timer = null
      void this.flush()
    }, wait)
  }

  private async flush(): Promise<void> {
    if (this.disposed || this.paused || this.inFlight !== null) return
    const first = this.pending.entries().next()
    if (first.done) return
    const [key, entry] = first.value
    const wait = this.delay()
    if (wait > 0) {
      this.schedule()
      return
    }
    this.pending.delete(key)
    const known = this.known.get(key)
    if (known !== undefined && this.o.equals(known, entry.value)) {
      this.schedule()
      return
    }
    this.inFlight = { key, value: entry.value }
    this.lastSendAt = this.clock.now()
    let ok = false
    try {
      ok = await this.o.send(key, entry.value)
    } catch {
      ok = false
    }
    this.inFlight = null
    if (this.disposed) {
      this.wake()
      return
    }
    if (ok) {
      this.acknowledgedAt = this.clock.now()
      this.known.set(key, entry.value)
      this.fails.delete(key)
      if (this.failed.delete(key)) this.o.onRecover?.(key)
    } else if (entry.retract) {
      this.known.delete(key)
      entry.retract()
    } else {
      this.known.delete(key)
      const n = (this.fails.get(key) ?? 0) + 1
      this.fails.set(key, n)
      if (n >= FAILS_BEFORE_ERROR && !this.failed.has(key)) {
        this.failed.add(key)
        this.o.onError?.(key, entry.value)
      }
      // A newer pending value supersedes the failed one; otherwise retry it once.
      if (!this.pending.has(key) && n < FAILS_BEFORE_ERROR) this.pending.set(key, { value: entry.value })
    }
    this.wake()
    this.schedule()
  }
}
