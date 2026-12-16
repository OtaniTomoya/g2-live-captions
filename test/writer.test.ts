import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WriteLane } from '../src/glasses/writer'

interface Call {
  key: string
  value: string
  at: number
}

function setup(results: boolean[] = [], interval = 150, delay = 10) {
  const calls: Call[] = []
  let active = 0
  let maxActive = 0
  const errors: string[] = []
  const recovered: string[] = []
  const lane = new WriteLane<string>({
    minIntervalMs: interval,
    equals: (a, b) => a === b,
    send: async (key, value) => {
      calls.push({ key, value, at: Date.now() })
      active++
      maxActive = Math.max(maxActive, active)
      await new Promise((r) => setTimeout(r, delay))
      active--
      return results.length > 0 ? (results.shift() as boolean) : true
    },
    onError: (k) => errors.push(k),
    onRecover: (k) => recovered.push(k),
  })
  return { lane, calls, errors, recovered, maxActive: () => maxActive }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('WriteLane (SPEC §5.6)', () => {
  it('coalesces: latest value wins, sends ≥ 150 ms apart, never concurrently', async () => {
    const t = setup()
    for (let i = 0; i < 20; i++) {
      t.lane.set('cue', `v${i}`)
      await vi.advanceTimersByTimeAsync(20)
    }
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.maxActive()).toBe(1)
    for (let i = 1; i < t.calls.length; i++) {
      expect((t.calls[i] as Call).at - (t.calls[i - 1] as Call).at).toBeGreaterThanOrEqual(150)
    }
    expect(t.calls.at(-1)?.value).toBe('v19')
    expect(t.calls.length).toBeLessThan(20)
  })

  it('skips unchanged content', async () => {
    const t = setup()
    t.lane.set('cue', 'a')
    await vi.advanceTimersByTimeAsync(500)
    t.lane.set('cue', 'a')
    await vi.advanceTimersByTimeAsync(500)
    expect(t.calls.map((c) => c.value)).toEqual(['a'])
    // changed then changed back before the next send → nothing sent
    t.lane.set('cue', 'b')
    t.lane.set('cue', 'a')
    await vi.advanceTimersByTimeAsync(500)
    expect(t.calls.map((c) => c.value)).toEqual(['a'])
  })

  it('does not resend the value currently in flight', async () => {
    const t = setup([], 150, 100)
    t.lane.set('cue', 'a')
    await vi.advanceTimersByTimeAsync(10)
    t.lane.set('cue', 'a')
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.calls).toHaveLength(1)
  })

  it('retries a failed write once, then reports; recovers on the next success', async () => {
    const t = setup([false, false, true])
    t.lane.set('status', 'x')
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.calls.map((c) => c.value)).toEqual(['x', 'x'])
    expect(t.errors).toEqual(['status'])
    t.lane.set('status', 'y')
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.recovered).toEqual(['status'])
  })

  it('a failure then success on retry reports nothing', async () => {
    const t = setup([false, true])
    t.lane.set('status', 'x')
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.calls).toHaveLength(2)
    expect(t.errors).toEqual([])
  })

  it('a rejected send counts as a failure', async () => {
    const errors: string[] = []
    const lane = new WriteLane<string>({
      minIntervalMs: 150,
      equals: (a, b) => a === b,
      send: () => Promise.reject(new Error('ble')),
      onError: (k) => errors.push(k),
    })
    lane.set('k', 'v')
    await vi.advanceTimersByTimeAsync(1000)
    expect(errors).toEqual(['k'])
  })

  it('a newer value supersedes a failed one (no stale retry)', async () => {
    const t = setup([false, true], 150, 50)
    t.lane.set('cue', 'old')
    await vi.advanceTimersByTimeAsync(10)
    t.lane.set('cue', 'new')
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.calls.map((c) => c.value)).toEqual(['old', 'new'])
    expect(t.errors).toEqual([])
  })

  it('failures are counted across superseding values: onError after 2 even while content changes', async () => {
    const t = setup(Array(40).fill(false), 150, 10)
    for (let i = 0; i < 20; i++) {
      t.lane.set('cue', `v${i}`)
      await vi.advanceTimersByTimeAsync(160)
    }
    expect(t.calls.length).toBeGreaterThanOrEqual(10)
    expect(t.errors).toEqual(['cue'])
  })

  it('a success resets the failure count', async () => {
    const t = setup([false, true, false, true], 150, 10)
    for (const v of ['a', 'b', 'c', 'd']) {
      t.lane.set('cue', v)
      await vi.advanceTimersByTimeAsync(400)
    }
    expect(t.calls.map((c) => c.value)).toEqual(['a', 'a', 'b', 'b', 'c', 'd'])
    expect(t.errors).toEqual([])
  })

  it('markKnown (content delivered by a rebuild) clears failure state and reports recovery', async () => {
    const t = setup([false, false], 150, 10)
    t.lane.set('cue', 'a')
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.errors).toEqual(['cue'])
    t.lane.markKnown('cue', 'a')
    expect(t.recovered).toEqual(['cue'])
    t.lane.set('cue', 'a')
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.calls).toHaveLength(2)
  })

  it('shared lane serves keys in turn with the interval (image ≤ 4/s)', async () => {
    const t = setup([], 250)
    t.lane.set('aperture', 'a0') // coalesced away by a1
    t.lane.set('aperture', 'a1')
    await vi.advanceTimersByTimeAsync(1)
    t.lane.set('icon', 'i1')
    t.lane.set('aperture', 'a2')
    await vi.advanceTimersByTimeAsync(2000)
    expect(t.calls.map((c) => `${c.key}:${c.value}`)).toEqual(['aperture:a1', 'icon:i1', 'aperture:a2'])
    for (let i = 1; i < t.calls.length; i++) {
      expect((t.calls[i] as Call).at - (t.calls[i - 1] as Call).at).toBeGreaterThanOrEqual(250)
    }
  })

  it('pause holds sends; settled() waits for the in-flight one; markKnown skips equal pending', async () => {
    const t = setup([], 150, 100)
    t.lane.set('cue', 'a')
    await vi.advanceTimersByTimeAsync(5)
    t.lane.pause()
    let settled = false
    void t.lane.settled().then(() => {
      settled = true
    })
    t.lane.set('cue', 'b')
    await vi.advanceTimersByTimeAsync(50)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(100)
    expect(settled).toBe(true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.calls.map((c) => c.value)).toEqual(['a'])
    t.lane.markKnown('cue', 'b')
    t.lane.resume()
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.calls.map((c) => c.value)).toEqual(['a'])
  })

  it('forget() makes the next set send even if equal; dropPending removes keys', async () => {
    const t = setup()
    t.lane.set('cue', 'a')
    await vi.advanceTimersByTimeAsync(500)
    t.lane.forget()
    t.lane.set('cue', 'a')
    await vi.advanceTimersByTimeAsync(500)
    expect(t.calls).toHaveLength(2)
    t.lane.pause()
    t.lane.set('cue', 'z')
    t.lane.dropPending()
    t.lane.resume()
    await vi.advanceTimersByTimeAsync(500)
    expect(t.calls).toHaveLength(2)
  })

  it('dispose cancels timers and pending writes', async () => {
    const t = setup()
    t.lane.set('cue', 'a')
    await vi.advanceTimersByTimeAsync(500)
    t.lane.set('cue', 'b')
    t.lane.dispose()
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.calls.map((c) => c.value)).toEqual(['a'])
    t.lane.set('cue', 'c')
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.calls).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })
  it('keeps the write interval through wall time changes', async () => {
    const { lane, calls } = setup()
    lane.set('strip', 'before')
    await vi.advanceTimersByTimeAsync(20)
    vi.setSystemTime(-3600000)
    lane.set('strip', 'back')
    await vi.advanceTimersByTimeAsync(129)
    expect(calls.map((c) => c.value)).toEqual(['before'])
    await vi.advanceTimersByTimeAsync(1)
    expect(calls.map((c) => c.value)).toEqual(['before', 'back'])
    vi.setSystemTime(3600000)
    lane.set('strip', 'forward')
    await vi.advanceTimersByTimeAsync(149)
    expect(calls).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(calls.at(-1)?.value).toBe('forward')
    lane.dispose()
  })
})
