import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AudioInput,
  chooseMicSource,
  type MicBridge,
  MicCheck,
  type MicState,
  micStatusLine,
  NoInputWatchdog,
  PcmDecoder,
  PcmQueue,
  type RawPcm,
  rms,
  toLeBytes,
} from '../src/audio/input'
import type { MicSource } from '../src/config'
import type { PcmFrame } from '../src/stt/types'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('PcmDecoder (s16le)', () => {
  it('decodes little-endian signed samples from Uint8Array and number[]', () => {
    const d = new PcmDecoder()
    expect([...d.decode(Uint8Array.of(0x01, 0x00, 0xff, 0xff, 0x00, 0x80, 0xff, 0x7f))]).toEqual([1, -1, -32768, 32767])
    expect([...d.decode([0x34, 0x12])]).toEqual([0x1234])
  })
  it('carries an odd byte into the next frame', () => {
    const d = new PcmDecoder()
    expect([...d.decode(Uint8Array.of(0x01, 0x00, 0x02))]).toEqual([1])
    expect([...d.decode(Uint8Array.of(0x00, 0x03, 0x00))]).toEqual([2, 3])
    expect([...d.decode(Uint8Array.of())]).toEqual([])
    expect([...d.decode(Uint8Array.of(0xff))]).toEqual([])
    expect([...d.decode(Uint8Array.of(0xff))]).toEqual([-1])
  })
  it('reset drops the carried byte', () => {
    const d = new PcmDecoder()
    d.decode(Uint8Array.of(0x05))
    d.reset()
    expect([...d.decode(Uint8Array.of(0x01, 0x00))]).toEqual([1])
  })
  it('masks out-of-range numbers from JSON transport', () => {
    expect([...new PcmDecoder().decode([0x101, -1])]).toEqual([-255])
  })
  it('round-trips through toLeBytes on a subarray view', () => {
    const samples = Int16Array.of(9, 1, -2, 300).subarray(1, 3)
    const bytes = toLeBytes(samples)
    expect([...bytes]).toEqual([1, 0, 0xfe, 0xff])
    expect([...new PcmDecoder().decode(bytes)]).toEqual([1, -2])
  })
})

describe('rms', () => {
  it('is 0 for silence/empty and ~1 for full scale', () => {
    expect(rms(new Int16Array(0))).toBe(0)
    expect(rms(new Int16Array(100))).toBe(0)
    expect(rms(new Int16Array(100).fill(-32768))).toBeCloseTo(1, 5)
  })
})

describe('PcmQueue', () => {
  const f = (n: number): PcmFrame => ({ samples: new Int16Array(n), speaker: 'unknown', at: 0 })
  it('drops the oldest past the sample cap and counts drops', () => {
    const q = new PcmQueue(1000)
    for (let i = 0; i < 5; i++) q.push(f(300))
    expect(q.queuedSamples).toBe(900)
    expect(q.dropped).toBe(2)
    expect(q.drain()).toHaveLength(3)
    expect(q.length).toBe(0)
  })
  it('a single frame larger than the cap is dropped, not kept', () => {
    const q = new PcmQueue(100)
    q.push(f(50))
    q.push(f(200))
    expect(q.length).toBe(0)
    expect(q.dropped).toBe(2)
  })
})

describe('NoInputWatchdog', () => {
  it('reports no input after 3 s without frames and clears on the next frame', () => {
    const changes: boolean[] = []
    const w = new NoInputWatchdog((v) => changes.push(v))
    w.start()
    for (let i = 0; i < 10; i++) {
      vi.advanceTimersByTime(500)
      w.frame()
    }
    expect(changes).toEqual([])
    vi.advanceTimersByTime(2999)
    expect(changes).toEqual([])
    vi.advanceTimersByTime(1)
    expect(changes).toEqual([true])
    vi.advanceTimersByTime(10_000)
    expect(changes).toEqual([true])
    w.frame()
    expect(changes).toEqual([true, false])
    vi.advanceTimersByTime(3000)
    expect(changes).toEqual([true, false, true])
    w.stop()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('mic source rules (SPEC §10)', () => {
  it('glasses-started sessions always use the glasses mic; phone-started use the setting', () => {
    expect(chooseMicSource('phone', 'glasses')).toBe('glasses')
    expect(chooseMicSource('phone', 'phone')).toBe('phone')
    expect(chooseMicSource('glasses', 'phone')).toBe('glasses')
  })
})

function fakeBridge(results: boolean[] = []) {
  let cb: ((f: { pcm: RawPcm; speakerRole?: unknown }) => void) | null = null
  const calls: [boolean, MicSource | undefined][] = []
  let subs = 0
  const bridge: MicBridge = {
    audioControl: async (open, source) => {
      calls.push([open, source])
      if (!open) return true
      const r = results.shift()
      if (r === undefined) return true
      return r
    },
    onAudio: (c) => {
      subs++
      cb = c
      return () => {
        subs--
        if (cb === c) cb = null
      }
    },
  }
  return {
    bridge,
    calls,
    subs: () => subs,
    send: (pcm: RawPcm, speakerRole?: unknown) => cb?.({ pcm, speakerRole }),
  }
}

describe('AudioInput', () => {
  function make(results: boolean[] = []) {
    const fb = fakeBridge(results)
    const frames: PcmFrame[] = []
    const states: MicState[] = []
    const input = new AudioInput(fb.bridge, { onFrame: (f) => frames.push(f), onState: (s) => states.push(s) })
    return { ...fb, input, frames, states }
  }

  it('opens and decodes frames with speaker role', async () => {
    const m = make()
    await expect(m.input.start('glasses')).resolves.toBe(true)
    m.send(Uint8Array.of(1, 0, 2), 'self')
    m.send([0, 3, 0], 'bogus')
    expect(m.frames.map((f) => [...f.samples])).toEqual([[1], [2, 3]])
    expect(m.frames.map((f) => f.speaker)).toEqual(['self', 'unknown'])
  })

  it('warm-up: retries twice 1 s apart, then succeeds', async () => {
    const m = make([false, false, true])
    const p = m.input.start('glasses')
    await vi.advanceTimersByTimeAsync(999)
    expect(m.calls.filter((c) => c[0])).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(m.calls.filter((c) => c[0])).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1000)
    await expect(p).resolves.toBe(true)
    expect(m.states.at(-1)).toEqual({ kind: 'on', source: 'glasses' })
  })

  it('three failures (or throws) → micError', async () => {
    const m = make([false, false, false])
    const p = m.input.start('phone')
    await vi.advanceTimersByTimeAsync(2000)
    await expect(p).resolves.toBe(false)
    expect(m.states.at(-1)).toEqual({ kind: 'error', source: 'phone' })
    expect(micStatusLine(m.states.at(-1)!)).toEqual({ severity: 'error', text: '▲ マイクを開けません' })
    expect(m.subs()).toBe(0)
  })

  it('stop during warm-up cancels retries and leaves the mic off', async () => {
    const m = make([false, true])
    const p = m.input.start('glasses')
    await vi.advanceTimersByTimeAsync(10)
    await m.input.stop()
    await vi.advanceTimersByTimeAsync(5000)
    await expect(p).resolves.toBe(false)
    expect(m.calls.filter((c) => c[0])).toHaveLength(1)
    expect(m.input.current.kind).toBe('off')
  })

  it('no frames for 3 s → noAudio, frames → on (A35)', async () => {
    const m = make()
    await m.input.start('glasses')
    vi.advanceTimersByTime(3000)
    expect(m.input.current.kind).toBe('noAudio')
    expect(micStatusLine(m.input.current)).toEqual({ severity: 'warn', text: '▲ 音声が届いていません' })
    m.send(Uint8Array.of(0, 0))
    expect(m.input.current.kind).toBe('on')
  })

  it('switching source restarts audio only, keeps one subscription, stop releases everything', async () => {
    const m = make()
    await m.input.start('glasses')
    await m.input.switchSource('phone')
    await m.input.start('phone')
    expect(m.subs()).toBe(1)
    expect(m.calls).toEqual([
      [true, 'glasses'],
      [false, undefined],
      [true, 'phone'],
      [false, undefined],
      [true, 'phone'],
    ])
    await m.input.stop()
    expect(m.subs()).toBe(0)
    expect(m.calls.at(-1)).toEqual([false, undefined])
    expect(vi.getTimerCount()).toBe(0)
    m.send(Uint8Array.of(1, 0))
    expect(m.frames).toHaveLength(0)
  })
})

describe('AudioInput close failures (SPEC §10)', () => {
  function rejecting(closeResults: (boolean | 'throw')[]) {
    const calls: boolean[] = []
    const bridge: MicBridge = {
      audioControl: async (open) => {
        calls.push(open)
        if (open) return true
        const r = closeResults.shift() ?? true
        if (r === 'throw') throw new Error('bridge')
        return r
      },
      onAudio: () => () => {},
    }
    const states: MicState[] = []
    const input = new AudioInput(bridge, { onFrame: () => {}, onState: (s) => states.push(s) })
    return { calls, input, states, closes: () => calls.filter((c) => !c).length }
  }

  it('a close that returns false or throws is retried twice 1 s apart, then closeError; a later stop() retries', async () => {
    const m = rejecting([false, 'throw', false])
    await m.input.start('glasses')
    const p = m.input.stop()
    await vi.advanceTimersByTimeAsync(0)
    expect(m.closes()).toBe(1)
    expect(m.input.current.kind).toBe('on')
    await vi.advanceTimersByTimeAsync(1000)
    expect(m.closes()).toBe(2)
    await vi.advanceTimersByTimeAsync(1000)
    await p
    expect(m.closes()).toBe(3)
    expect(m.input.current).toEqual({ kind: 'closeError' })
    expect(micStatusLine(m.input.current)).toEqual({ severity: 'error', text: '▲ マイクを閉じられません' })
    expect(m.states.map((s) => s.kind)).not.toContain('off')
    await m.input.stop()
    expect(m.closes()).toBe(4)
    expect(m.input.current.kind).toBe('off')
    await m.input.stop()
    expect(m.closes()).toBe(4) // known closed: no further bridge call
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a close confirmed on a retry ends off', async () => {
    const m = rejecting([false, true])
    await m.input.start('phone')
    const p = m.input.stop()
    await vi.advanceTimersByTimeAsync(1000)
    await p
    expect(m.closes()).toBe(2)
    expect(m.input.current.kind).toBe('off')
  })

  it('start() during close retries cancels them; the new open is not closed by a stale retry', async () => {
    const m = rejecting([false, false])
    await m.input.start('glasses')
    void m.input.stop()
    await vi.advanceTimersByTimeAsync(0)
    const started = m.input.start('phone')
    await vi.advanceTimersByTimeAsync(5000)
    await expect(started).resolves.toBe(true)
    expect(m.calls).toEqual([true, false, false, false, true])
    expect(['on', 'noAudio']).toContain(m.input.current.kind)
  })

  it('switching source when the open mic cannot be closed: closeError, no new open, a later stop() closes again', async () => {
    const calls: [boolean, MicSource | undefined][] = []
    const bridge: MicBridge = {
      audioControl: async (open, source) => {
        calls.push([open, source])
        return open && source === 'glasses'
      },
      onAudio: () => () => {},
    }
    const input = new AudioInput(bridge, { onFrame: () => {}, onState: () => {} })
    await expect(input.start('glasses')).resolves.toBe(true)
    const switched = input.switchSource('phone')
    await vi.advanceTimersByTimeAsync(5000)
    await expect(switched).resolves.toBe(false)
    expect(input.current).toEqual({ kind: 'closeError' })
    expect(calls.filter(([open]) => open)).toEqual([[true, 'glasses']])
    const p = input.stop()
    await vi.advanceTimersByTimeAsync(5000)
    await p
    expect(calls.filter(([open]) => !open)).toHaveLength(6)
    expect(input.current).toEqual({ kind: 'closeError' })
  })
})

describe('MicCheck (動作チェック stage 3)', () => {
  const tone = (amp: number) => new Int16Array(1600).fill(amp)
  it('no frames within 3 s → noFrames', () => {
    const c = new MicCheck(0)
    expect(c.result(2999)).toBeNull()
    expect(c.result(3000)).toMatchObject({ ok: false, cause: 'noFrames' })
  })
  it('frames but the level never rises → silent', () => {
    const c = new MicCheck(0)
    for (let t = 0; t < 5000; t += 100) c.feed(tone(20), t)
    expect(c.finish()).toMatchObject({ ok: false, cause: 'silent' })
  })
  it('speaking from the first frame (no quiet start) → ok, not silent', () => {
    const c = new MicCheck(0)
    for (let t = 0; t < 5000; t += 100) c.feed(tone(3000), t)
    expect(c.finish()).toEqual({ ok: true })
    const d = new MicCheck(0)
    for (let t = 0; t < 400; t += 100) d.feed(tone(3000), t)
    for (let t = 400; t < 5000; t += 100) d.feed(tone(20), t)
    expect(d.finish()).toEqual({ ok: true })
  })
  it('muted mic (digital silence) → silent', () => {
    const c = new MicCheck(0)
    for (let t = 0; t < 5000; t += 100) c.feed(tone(0), t)
    expect(c.finish()).toMatchObject({ ok: false, cause: 'silent' })
  })
  it('level rises while speaking → ok', () => {
    const c = new MicCheck(0)
    for (let t = 0; t < 1000; t += 100) c.feed(tone(20), t)
    c.feed(tone(3000), 1100)
    expect(c.result(1100)).toEqual({ ok: true })
  })
})

describe('AudioInput races', () => {
  it('a stale open that resolves after stop() is followed by a close (mic ends off)', async () => {
    let resolveOpen: (v: boolean) => void = () => {}
    const calls: boolean[] = []
    const bridge: MicBridge = {
      audioControl: (open) => {
        calls.push(open)
        return open ? new Promise<boolean>((r) => (resolveOpen = r)) : Promise.resolve(true)
      },
      onAudio: () => () => {},
    }
    const input = new AudioInput(bridge, { onFrame: () => {}, onState: () => {} })
    const p = input.start('glasses')
    for (let i = 0; i < 10 && calls.length === 0; i++) await Promise.resolve()
    expect(calls).toEqual([true])
    const stopped = input.stop()
    resolveOpen(true)
    await stopped
    await expect(p).resolves.toBe(false)
    expect(calls).toEqual([true, false])
    expect(input.current.kind).toBe('off')
  })

  it('overlapping start() calls: only the last one opens', async () => {
    const calls: [boolean, MicSource | undefined][] = []
    const bridge: MicBridge = {
      audioControl: async (open, source) => {
        calls.push([open, source])
        return true
      },
      onAudio: () => () => {},
    }
    const input = new AudioInput(bridge, { onFrame: () => {}, onState: () => {} })
    const a = input.start('glasses')
    const b = input.start('phone')
    expect(await a).toBe(false)
    expect(await b).toBe(true)
    expect(calls.at(-1)).toEqual([true, 'phone'])
    expect(input.current).toEqual({ kind: 'on', source: 'phone' })
  })
})
