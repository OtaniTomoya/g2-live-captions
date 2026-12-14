import { describe, expect, it, vi } from 'vitest'
import { SttSession } from '../src/stt/session'
import type { SttEngine, SttEvent } from '../src/stt/types'

function gate() {
  let release = () => {}
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  return { release, wait }
}

function engine(overrides: Partial<SttEngine> = {}): SttEngine {
  return {
    start: async () => {},
    restart: async () => {},
    stop: vi.fn(async () => {}),
    push: () => {},
    droppedFrames: 0,
    ...overrides,
  }
}

describe('capture shutdown (§10, §16)', () => {
  it('starts STT teardown even if the mic throws synchronously', async () => {
    const session = new SttSession(vi.fn())
    const stt = engine()
    await session.start(() => stt)
    const failure = new Error('close')
    const closing = session.stop({
      stop() {
        throw failure
      },
    })
    expect(stt.stop).toHaveBeenCalledOnce()
    expect(session.current).toBeNull()
    await expect(closing).rejects.toBe(failure)
  })

  it('an STT rejection cannot release a new start before the mic finishes closing', async () => {
    const session = new SttSession(vi.fn())
    const mic = gate()
    const failure = new Error('stop')
    await session.start(() =>
      engine({
        stop: async () => {
          throw failure
        },
      }),
    )
    const closing = session.stop({ stop: () => mic.wait })
    const rejected = vi.fn()
    const observed = closing.catch(rejected)
    const next = vi.fn(() => engine())
    const restart = session.start(next)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(rejected).not.toHaveBeenCalled()
    expect(next).not.toHaveBeenCalled()
    mic.release()
    await Promise.all([observed, restart])
    expect(rejected).toHaveBeenCalledWith(failure)
    expect(next).toHaveBeenCalledOnce()
    await session.stop()
  })

  it('only the latest replacement may connect after a slow STT stop', async () => {
    const session = new SttSession(vi.fn())
    const old = gate()
    await session.start(() => engine({ stop: () => old.wait }))
    const stale = vi.fn(() => engine())
    const first = session.start(stale)
    const current = engine()
    const last = session.start(() => current)
    expect(session.current).toBeNull()
    old.release()
    await Promise.all([first, last])
    expect(stale).not.toHaveBeenCalled()
    expect(session.current).toBe(current)
    await session.stop()
  })

  it('an opening socket is stopped immediately and its late events cannot affect the replacement', async () => {
    const emit = vi.fn()
    const session = new SttSession(emit)
    const opening = gate()
    const entered = gate()
    const old = engine({
      start: async () => {
        entered.release()
        await opening.wait
      },
    })
    let late: (event: SttEvent) => void = () => {}
    const start = session.start((send) => {
      late = send
      return old
    })
    await entered.wait
    const closing = session.stop()
    expect(old.stop).toHaveBeenCalledOnce()
    await closing
    const current = engine()
    await session.start(() => current)
    opening.release()
    await start
    late({ type: 'status', status: { kind: 'listening' } })
    expect(emit).not.toHaveBeenCalled()
    expect(session.current).toBe(current)
    expect(current.stop).not.toHaveBeenCalled()
    await session.stop()
  })
})
