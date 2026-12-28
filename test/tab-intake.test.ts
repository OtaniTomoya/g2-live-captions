import { afterEach, expect, it, vi } from 'vitest'
import { tabIntake } from '../src/stt/tab-intake'
import type { SttEvent } from '../src/stt/types'

afterEach(() => {
  vi.useRealTimers()
})
function setup() {
  let active = true
  vi.useFakeTimers()
  const c = new AbortController()
  let release!: () => void
  let emit!: (e: SttEvent) => void
  const opening = new Promise<void>((resolve) => {
    release = resolve
  })
  const engine = {
    start: vi.fn(() => opening),
    stop: vi.fn(async () => {}),
    restart: vi.fn(async () => {}),
    push: vi.fn(),
    droppedFrames: 0,
  }
  const event = vi.fn(),
    loss = vi.fn(),
    ended = vi.fn()
  const create = vi.fn((cb: (e: SttEvent) => void) => {
    emit = cb
    return engine
  })
  const gap = vi.fn()
  const intake = tabIntake({
    gap,
    create,
    event,
    loss,
    ended,
    epochs: () => (active ? { translation: 1, search: 2 } : undefined),
  })
  const feed = (n: number) => intake.audio(new ArrayBuffer(1280), 640 * n, 0, c.signal)
  return {
    report: (e: SttEvent) => emit(e),
    revoke: () => {
      active = false
    },
    intake,
    gap,
    feed,
    create,
    release,
    engine,
    c,
    event,
    loss,
    ended,
    late: () => emit({ type: 'partial', text: '例', speaker: 'self', startMs: 0, endMs: 40 }),
  }
}
it('accepts audio during startup, reporting overflow without delaying receipts', async () => {
  const s = setup()
  expect(s.create).not.toHaveBeenCalled()
  for (let i = 0; i < 126; i++) {
    expect(await s.feed(i)).toBe(true)
    await vi.advanceTimersByTimeAsync(40)
  }
  expect(s.engine.start).toHaveBeenCalledOnce()
  expect(s.loss).toHaveBeenCalledOnce()
  expect(s.engine.push).not.toHaveBeenCalled()
  s.release()
  await vi.advanceTimersByTimeAsync(0)
  expect(s.engine.push).toHaveBeenCalledTimes(125)
  s.late()
  expect(s.event).toHaveBeenCalledWith(expect.objectContaining({ speaker: 'other' }))
  await vi.advanceTimersByTimeAsync(3000)
  expect(s.ended).toHaveBeenCalledWith(true)
  expect(s.engine.stop).toHaveBeenCalledOnce()
})
it('drops audio and events on abort while starting', async () => {
  const s = setup()
  await s.feed(0)
  await vi.advanceTimersByTimeAsync(0)
  s.c.abort()
  s.release()
  await vi.advanceTimersByTimeAsync(1)
  s.late()
  expect(s.event).not.toHaveBeenCalled()
  expect(s.engine.stop).toHaveBeenCalledOnce()
  expect(s.engine.push).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('does not open an engine when consent expires before the first block', async () => {
  const s = setup()
  s.revoke()
  expect(await s.feed(0)).toBe(false)
  expect(s.create).not.toHaveBeenCalled()
  expect(s.ended).toHaveBeenCalledWith(false)
  expect(vi.getTimerCount()).toBe(0)
})
it('rejects queued speech after consent changes during startup', async () => {
  const s = setup()
  expect(await s.feed(0)).toBe(true)
  await vi.advanceTimersByTimeAsync(0)
  s.revoke()
  s.release()
  await vi.advanceTimersByTimeAsync(0)
  expect(s.engine.stop).toHaveBeenCalledOnce()
  expect(s.engine.push).not.toHaveBeenCalled()
  expect(s.ended).toHaveBeenCalledWith(true)
  expect(vi.getTimerCount()).toBe(0)
})
it('rejects a different channel and blocks late events after revocation', async () => {
  const s = setup()
  s.release()
  await s.feed(0)
  await vi.advanceTimersByTimeAsync(40)
  expect(await s.intake.audio(new ArrayBuffer(1280), 640, 0, new AbortController().signal)).toBe(false)
  expect(s.engine.push).toHaveBeenCalledOnce()
  s.late()
  expect(s.event).not.toHaveBeenCalled()
  expect(s.engine.stop).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})
it('drops a delayed startup even if audio keeps arriving', async () => {
  const s = setup()
  for (let n = 0; n < 750; n++) {
    expect(await s.feed(n)).toBe(true)
    await vi.advanceTimersByTimeAsync(40)
  }
  expect(s.ended).toHaveBeenCalledOnce()
  expect(s.loss).toHaveBeenCalledOnce()
  expect(s.engine.stop).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})
it('keeps elapsed sample time across a phone clock adjustment', async () => {
  const s = setup()
  const origin = Date.now()
  s.release()
  await s.feed(0)
  await vi.advanceTimersByTimeAsync(40)
  vi.setSystemTime(origin - 60000)
  expect(await s.feed(1)).toBe(true)
  expect(s.engine.push.mock.calls[1]?.[0].at).toBe(origin + 40)
  s.intake.stop()
})
it.each([true, false])(
  'requires listening before the deadline even after start resolves (listening %s)',
  async (listening) => {
    const s = setup()
    s.release()
    for (let n = 0; n < 750; n++) {
      expect(await s.feed(n)).toBe(true)
      if (n === 1 && listening) s.report({ type: 'status', status: { kind: 'listening' } })
      await vi.advanceTimersByTimeAsync(40)
    }
    expect(s.engine.stop).toHaveBeenCalledTimes(listening ? 0 : 1)
    s.intake.stop()
  },
)
it('reports engine loss with a terminal event before another frame arrives', async () => {
  const s = setup()
  s.release()
  await s.feed(0)
  await vi.advanceTimersByTimeAsync(40)
  s.engine.droppedFrames++
  s.report({ type: 'status', status: { kind: 'error', reason: '音声認識の利用上限です' } })
  expect(s.loss).toHaveBeenCalledOnce()
  expect(s.ended).toHaveBeenCalledWith(true)
})
it('does not let a late listening event beat a delayed timer', async () => {
  const s = setup()
  s.release()
  await s.feed(0)
  await vi.advanceTimersByTimeAsync(1)
  vi.spyOn(performance, 'now').mockReturnValue(31000)
  try {
    s.report({ type: 'status', status: { kind: 'listening' } })
    expect(s.engine.stop).toHaveBeenCalledOnce()
  } finally {
    vi.restoreAllMocks()
    s.intake.stop()
  }
})

it('separates every new engine loss without repeating the session warning', async () => {
  const s = setup()
  s.release()
  await s.feed(0)
  await vi.advanceTimersByTimeAsync(40)
  for (let n = 1; n <= 3; n++) {
    if (n !== 2) s.engine.droppedFrames++
    await s.feed(n)
    await vi.advanceTimersByTimeAsync(40)
  }
  expect(s.loss).toHaveBeenCalledOnce()
  expect(s.gap).toHaveBeenCalledTimes(2)
  s.intake.stop()
})
