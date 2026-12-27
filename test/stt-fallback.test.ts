import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FallbackStt } from '../src/stt/fallback'
import { type PcmFrame, STT_REASON, type SttEvent, type SttStatus, type SttTail } from '../src/stt/types'

const frame = (id: number): PcmFrame => ({
  samples: Int16Array.of(id),
  speaker: 'self',
  at: id,
  translationEpoch: 6,
  searchEpoch: 7,
})
const line = { text: '末尾', speaker: 'other' as const, startMs: 1, endMs: 2 }
function setup(offline = false) {
  const events: SttEvent[] = []
  const net = new EventTarget()
  vi.stubGlobal('navigator', { onLine: !offline })
  vi.stubGlobal('addEventListener', net.addEventListener.bind(net))
  vi.stubGlobal('removeEventListener', net.removeEventListener.bind(net))
  const audio = () => ({
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    restart: vi.fn(async () => {}),
    push: vi.fn((_f: PcmFrame) => {}),
    droppedFrames: 0,
  })
  const cloud = audio()
  const local = () => ({
    ...audio(),
    finish: vi.fn(() => Promise.resolve<SttTail>({ lines: [line], incomplete: false })),
  })
  const locals: ReturnType<typeof local>[] = []
  let send!: (e: SttEvent) => void
  const engine = new FallbackStt(
    (cb) => {
      send = cb
      return cloud
    },
    () => {
      const l = local()
      locals.push(l)
      return l
    },
    (e) => events.push(e),
  )
  const status = (status: SttStatus) => send({ type: 'status', status })
  const open = () => status({ kind: 'listening' })
  const close = () => status({ kind: 'reconnecting', failedCycles: 1 })
  const online = () => net.dispatchEvent(new Event('online'))
  return {
    engine,
    locals,
    cloud,
    status,
    open,
    close,
    events,
    online,
    send,
    offlineNow: () => net.dispatchEvent(new Event('offline')),
  }
}
describe('§117 offline speech', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })
  it('receives completed Realtime turns synchronously during offline transfer only', async () => {
    const { engine, cloud, events, open, offlineNow, send, close, locals } = setup()
    await engine.start()
    open()
    Object.assign(cloud, {
      takeUnsent: () => {
        send({ ...line, type: 'final' })
        close()
        return [frame(3)]
      },
    })
    offlineNow()
    send({ ...line, type: 'final' })
    expect(events.filter((e) => e.type === 'final')).toEqual([{ ...line, type: 'final' }])
    expect(locals[0]?.push.mock.calls).toEqual([[frame(3)]])
    await engine.stop()
  })
  it.each([false, true])('captures the initial queue once, offline %s', async (offline) => {
    const { engine, locals, cloud, open, events, online } = setup(offline)
    await engine.start()
    engine.push(frame(1))
    await vi.advanceTimersByTimeAsync(1999)
    expect(locals.length).toBe(offline ? 1 : 0)
    await vi.advanceTimersByTimeAsync(1)
    expect(locals[0]?.push.mock.calls).toEqual([[frame(1)]])
    if (offline) online()
    open()
    engine.push(frame(2))
    expect(cloud.push).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(0)
    expect(events.filter((e) => e.type === 'final')).toEqual([{ ...line, type: 'final' }])
    expect(cloud.push.mock.calls).toEqual([[frame(2)]])
    await engine.stop()
  })
  it('keeps capture order and honors a second outage during return', async () => {
    const { engine, locals, cloud, open, close, events } = setup()
    await engine.start()
    open()
    engine.push(frame(1))
    close()
    close()
    engine.push(frame(2))
    open()
    close()
    engine.push(frame(3))
    open()
    await vi.advanceTimersByTimeAsync(0)
    engine.push(frame(4))
    expect(cloud.push.mock.calls).toEqual([[frame(1)], [frame(4)]])
    expect(locals.map((l) => l.push.mock.calls)).toEqual([[[frame(2)]], [[frame(3)]]])
    expect(events.filter((e) => e.type === 'final')).toHaveLength(2)
    await engine.stop()
  })
  it('takes over a drain on End, never resumes a stopped cloud', async () => {
    const { engine, open, close, locals, cloud, events } = setup()
    await engine.start()
    close()
    engine.push(frame(1))
    open()
    engine.push(frame(2))
    const tail = await engine.finish?.()
    expect(tail).toEqual({ lines: [line, line], incomplete: false })
    expect(locals[0]?.finish).toHaveBeenCalledTimes(1)
    expect(locals[1]?.push.mock.calls).toEqual([[frame(2)]])
    expect(events.filter((e) => e.type === 'final')).toHaveLength(0)
    expect(cloud.push).not.toHaveBeenCalled()
    await engine.stop()
  })
  it('limits online retries to one and ignores late open and error events', async () => {
    const { engine, status, online, cloud, events, open } = setup()
    await engine.start()
    status({ kind: 'gaveUp', reason: STT_REASON.gaveUp })
    online()
    online()
    expect(cloud.restart).toHaveBeenCalledTimes(1)
    status({ kind: 'error', reason: STT_REASON.keyNeeded })
    online()
    expect(cloud.restart).toHaveBeenCalledTimes(1)
    expect(events.at(-1)).toMatchObject({ status: { kind: 'error', reason: STT_REASON.keyNeeded } })
    await engine.stop()
    const before = events.length
    online()
    open()
    await vi.advanceTimersByTimeAsync(5000)
    expect(events).toHaveLength(before)
  })
  it.each(['stall', 'queue', 'refusal'] as const)(
    'checkpoints cloud loss on %s even after full local recovery',
    async (cause) => {
      const { engine, cloud, events, open, close, status } = setup()
      await engine.start()
      open()
      cloud.push.mockImplementationOnce(() => {
        cloud.droppedFrames += 2
        if (cause === 'stall') close()
        if (cause === 'refusal') status({ kind: 'error', reason: STT_REASON.keyNeeded })
      })
      engine.push(frame(1))
      expect(events.at(-1)).toMatchObject({
        status: {
          fallback: 'lost',
          kind: cause === 'refusal' ? 'error' : cause === 'stall' ? 'reconnecting' : 'listening',
        },
      })
      expect(engine.droppedFrames).toBe(2)
      await vi.advanceTimersByTimeAsync(3000)
      if (cause === 'stall') open()
      await vi.advanceTimersByTimeAsync(1000)
      expect(events.at(-1)).toEqual({
        type: 'status',
        status: cause === 'refusal' ? { kind: 'error', reason: STT_REASON.keyNeeded } : { kind: 'listening' },
      })
      expect(await engine.finish?.()).toEqual({ lines: [], incomplete: true })
      await engine.stop()
    },
  )
  it('reports a later async cloud loss again, without replaying or double counting', async () => {
    const { engine, cloud, events, open, close } = setup()
    await engine.start()
    open()
    for (const count of [1, 3]) {
      cloud.droppedFrames = count
      close()
      expect(events.at(-1)).toMatchObject({ status: { kind: 'reconnecting', fallback: 'lost' } })
      open()
      await vi.advanceTimersByTimeAsync(4000)
      expect(engine.droppedFrames).toBe(count)
    }
    expect(cloud.push).not.toHaveBeenCalled()
    await engine.stop()
  })
  it('coalesces ongoing provider overflow but extends the warning until four seconds after the last loss', async () => {
    const { engine, cloud, open, events } = setup()
    await engine.start()
    open()
    cloud.push.mockImplementation(() => {
      cloud.droppedFrames++
    })
    engine.push(frame(1))
    await vi.advanceTimersByTimeAsync(3000)
    engine.push(frame(2))
    await vi.advanceTimersByTimeAsync(3999)
    expect(events.filter((e) => e.type === 'status' && e.status.fallback === 'lost')).toHaveLength(1)
    expect(events.at(-1)).toMatchObject({ status: { fallback: 'lost' } })
    await vi.advanceTimersByTimeAsync(1)
    expect(events.at(-1)).toEqual({ type: 'status', status: { kind: 'listening' } })
    await engine.stop()
  })
  it('accounts for held audio discarded by a refusal before the initial open', async () => {
    const { engine, status, events } = setup()
    await engine.start()
    engine.push(frame(1))
    status({ kind: 'error', reason: STT_REASON.keyNeeded })
    expect(events.at(-1)).toMatchObject({ status: { kind: 'error', fallback: 'lost', reason: STT_REASON.keyNeeded } })
    expect(engine.droppedFrames).toBe(1)
    expect(await engine.finish?.()).toMatchObject({ incomplete: true })
    await engine.stop()
  })
  it('bounds held audio during recovery and reports the loss', async () => {
    const { engine, close, open, events } = setup()
    await engine.start()
    close()
    open()
    for (let i = 0; i < 6; i++) engine.push({ ...frame(i), samples: new Int16Array(16000) })
    expect(engine.droppedFrames).toBe(1)
    expect(events.at(-1)).toMatchObject({ status: { fallback: 'lost' } })
    await engine.stop()
  })
})
describe('§117 outage boundaries', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })
  it('keeps dictation eligibility current while displaying a loss warning', async () => {
    const { engine, open, close, events, locals } = setup()
    await engine.start()
    close()
    locals[0]!.finish.mockResolvedValue({ lines: [], incomplete: true })
    open()
    await vi.advanceTimersByTimeAsync(0)
    expect(events.at(-1)).toMatchObject({ status: { kind: 'listening', fallback: 'lost' } })
    close()
    expect(events.at(-1)).toMatchObject({ status: { kind: 'reconnecting', fallback: 'lost' } })
    await engine.stop()
  })
  it('clears a provisional caption when offline arrives before the provider close', async () => {
    const { engine, open, send, events, offlineNow } = setup()
    await engine.start()
    open()
    send({ ...line, type: 'partial' })
    offlineNow()
    expect(events.filter((e) => e.type === 'partial').at(-1)).toMatchObject({ text: '' })
    await engine.stop()
  })
  it('reports a failed local drain even after a second disconnect', async () => {
    const { engine, open, close, events, locals } = setup()
    await engine.start()
    close()
    locals[0]!.finish.mockResolvedValue({ lines: [line], incomplete: true })
    open()
    close()
    await vi.advanceTimersByTimeAsync(0)
    expect(events.at(-1)).toMatchObject({ status: { fallback: 'lost' } })
    expect(await engine.finish?.()).toMatchObject({ incomplete: true })
    await engine.stop()
  })
  it('warns again on a separate overflow and marks saved speech incomplete', async () => {
    const { engine, open, close, events } = setup()
    await engine.start()
    for (let i = 0; i < 2; i++) {
      close()
      open()
      engine.push({ ...frame(1), samples: new Int16Array(80001) })
      await vi.advanceTimersByTimeAsync(0)
      expect(events.filter((e) => e.type === 'status').at(-1)).toMatchObject({ status: { fallback: 'lost' } })
      await vi.advanceTimersByTimeAsync(4000)
      expect(events.at(-1)).toEqual({ type: 'status', status: { kind: 'listening' } })
    }
    expect(await engine.finish?.()).toMatchObject({ incomplete: true })
    await engine.stop()
  })
})
it('retains offline speech and surfaces a terminal provider failure without auto-retry (§117)', async () => {
  const { engine, close, status, online, cloud, events } = setup()
  try {
    await engine.start()
    close()
    engine.push(frame(1))
    status({ kind: 'error', reason: STT_REASON.quota })
    online()
    expect(cloud.restart).not.toHaveBeenCalled()
    expect(events.at(-1)).toMatchObject({ status: { kind: 'error', reason: STT_REASON.quota } })
    expect(await engine.finish?.()).toMatchObject({ lines: [line] })
  } finally {
    await engine.stop()
    vi.unstubAllGlobals()
  }
})
it('holds loss across a quick recovery then restores the most recent state (§117)', async () => {
  vi.useFakeTimers()
  const { engine, close, open, events } = setup()
  try {
    await engine.start()
    close()
    open()
    engine.push({ ...frame(1), samples: new Int16Array(80000) })
    expect(engine.droppedFrames).toBe(0)
    engine.push(frame(2))
    await vi.advanceTimersByTimeAsync(3999)
    expect(events.filter((e) => e.type === 'status').at(-1)).toMatchObject({ status: { fallback: 'lost' } })
    await vi.advanceTimersByTimeAsync(1)
    expect(events.at(-1)).toEqual({ type: 'status', status: { kind: 'listening' } })
  } finally {
    await engine.stop()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
it('preserves terminal status and reports overflow even during authentication failure (§117)', async () => {
  vi.useFakeTimers()
  const { engine, close, open, status, events } = setup()
  try {
    await engine.start()
    close()
    open()
    status({ kind: 'error', reason: STT_REASON.keyNeeded })
    engine.push({ ...frame(1), samples: new Int16Array(80001) })
    expect(events.at(-1)).toMatchObject({ status: { kind: 'error', reason: STT_REASON.keyNeeded, fallback: 'lost' } })
    await vi.advanceTimersByTimeAsync(4000)
    expect(events.at(-1)).toMatchObject({
      status: { kind: 'error', reason: STT_REASON.keyNeeded, fallback: 'loading' },
    })
  } finally {
    await engine.stop()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
