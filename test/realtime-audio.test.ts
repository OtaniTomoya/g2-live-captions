import { readFile } from 'node:fs/promises'
import { engineFromSource } from '@pipedog/resampler-wasm/engine'
import { expect, it, vi } from 'vitest'
import { convert } from '../src/stt/convert'
import { HeldAudio } from '../src/stt/handoff'
import { LocalAudio } from '../src/stt/local-audio'
import { Pump } from '../src/stt/pump'

it.each([160, 320, 512, 640, 1024])('resampler retains the pending tail for handoff %i', async (width) => {
  const engine = await engineFromSource(await readFile('node_modules/@pipedog/resampler-wasm/wasm/resampler.wasm'))
  const stream = engine.createStream(16000, 24000, { quality: 'HQ' })
  const detector = new LocalAudio({
    process: async () => ({ isSpeech: 1, notSpeech: 0 }),
    release: vi.fn(),
    reset_state: vi.fn(),
  })
  const held = new HeldAudio()
  const process = convert(detector, stream)
  let sent = 0
  let last = 0
  const raw = new Int16Array(512 * 30).fill(6000)
  for (let i = 0; i < raw.length; i += width) {
    const samples = raw.subarray(i, i + width)
    const frame = { samples, at: (i + samples.length) / 16, searchEpoch: 2, speaker: 'other' as const }
    held.add([frame])
    const { packets, retained } = await process([frame])
    const prepared = held.samples
    sent += packets.reduce((s, p) => s + p.audio.length, 0)
    const through = Math.ceil((sent * 2) / 3)
    expect(prepared).toBe(i + samples.length - last)
    held.release(prepared - retained)
    expect(held.samples).toBe(i + samples.length - through)
    last = through
  }
  expect(held.samples).toBeGreaterThan(0)
  const { packets, retained } = await process([], true)
  expect(retained).toBe(0)
  expect(packets.at(-1)?.commit).toBe(true)
  expect(packets.at(-1)?.meta).not.toHaveProperty('audio')
  expect(sent + packets.reduce((s, p) => s + p.audio.length, 0)).toBe(raw.length * 1.5)
  stream.destroy()
})
it.each(['ack', 'drop', 'mid', 'worker'])('retains unattempted frames with %s', async (scenario) => {
  const engine = await engineFromSource(await readFile('node_modules/@pipedog/resampler-wasm/wasm/resampler.wasm'))
  const stream = engine.createStream(16000, 24000, { quality: 'HQ' })
  const detector = new LocalAudio({
    process: async () => ({ isSpeech: 1, notSpeech: 0 }),
    release: vi.fn(),
    reset_state: vi.fn(),
  })
  const convertBatch = convert(detector, stream)
  const pump = new Pump()
  const frames = [0, 1, 2].map((n) => ({
    samples: new Int16Array(3200).fill(n + 1),
    speaker: 'other' as const,
    at: (n + 1) * 200,
    searchEpoch: n,
  }))
  pump.accept(frames)
  if (scenario === 'worker') {
    expect(pump.take()).toEqual(frames)
    stream.destroy()
    return
  }
  const { packets, retained } = await convertBatch(frames, true)
  stream.destroy()
  pump.receive(packets, retained)
  let sent = 0,
    commits = 0
  const send = (s: Int16Array, commit: boolean) => {
    sent += s.length
    if (commit) commits++
  }
  pump.flush(send, () => scenario !== 'mid' || sent === 0)
  if (scenario === 'mid') {
    const remaining = pump.take()
    expect(remaining[0]?.samples.length).toBe(3200 - Math.ceil((sent * 2) / 3))
    expect(remaining.slice(1)).toEqual(frames.slice(1))
    return
  }
  expect(sent).toBe(4800)
  expect(commits).toBe(1)
  if (scenario === 'drop') {
    expect(pump.take()).toEqual(frames.slice(1))
    return
  }
  for (const id of ['A', 'B', 'C']) {
    pump.turns.ack(id)
    pump.flush(send, () => true)
  }
  expect(commits).toBe(3)
  expect(sent).toBe(14400)
  expect(pump.take()).toEqual([])
  expect(pump.turns.complete('C', '丙')).toEqual([])
  expect(pump.turns.complete('B', '乙')).toEqual([])
  expect(pump.turns.complete('A', '甲').map((x) => [x.text, x.searchEpoch])).toEqual([
    ['甲', 0],
    ['乙', 1],
    ['丙', 2],
  ])
})
it.each([80, 160, 320, 512, 640, 1024])('keeps only unsubmitted capture when using %i samples', async (width) => {
  const detector = new LocalAudio({
    process: async (a) => ({ isSpeech: a[0] ? 1 : 0, notSpeech: a[0] ? 0 : 1 }),
    release: vi.fn(),
    reset_state: vi.fn(),
  })
  const held = new HeldAudio()
  let through = 0
  detector.stream = (samples, end, meta) => {
    expect(meta.searchEpoch).toBe(2)
    expect(meta.startMs).toBe(256)
    if (end) expect(end.audio.length).toBe(512 * 34)
    through += samples.length
  }
  const raw = new Int16Array(512 * 50)
  raw.fill(8192, 16 * 512, 26 * 512)
  for (let i = 0; i < raw.length; i += width) {
    const samples = raw.subarray(i, i + width)
    const frame = { samples, at: (i + samples.length) / 16, searchEpoch: 2, speaker: 'other' as const }
    held.add([frame])
    await detector.accept(frame, false)
    held.release(held.samples - detector.retainedSamples)
    const at = i + samples.length
    if (at >= 20 * 512 && at < 42 * 512) expect(held.samples).toBe(at % 512)
    expect(held.samples).toBeLessThan(12 * 512)
  }
  expect(through).toBe(34 * 512)
  expect(held.samples).toBe(8 * 512)
})
it.each([80, 160, 512, 1024, 7000])('resamples VAD output at packet size %i', async (width) => {
  const engine = await engineFromSource(await readFile('node_modules/@pipedog/resampler-wasm/wasm/resampler.wasm'))
  const stream = engine.createStream(16000, 24000, { quality: 'HQ' })
  const source = new LocalAudio({
    process: async () => ({ isSpeech: 1, notSpeech: 0 }),
    reset_state: vi.fn(),
    release: vi.fn(),
  })
  let out: number[] = []
  const turns: number[] = []
  source.stream = (samples, end) => {
    if (samples.length) out.push(...stream.processSamples(Int16Array.from(samples, (v) => v * 32768)))
    if (end) {
      expect(!!end.capped).toBe(turns.length === 0)
      out.push(...stream.flushSamples())
      const whole = engine.resampleSamples(
        Int16Array.from(end.audio.subarray(0, turns.length ? 3080 : 81920), (v) => v * 32768),
        16000,
        24000,
        { quality: 'HQ' },
      )
      expect(Int16Array.from(out)).toEqual(whole)
      turns.push(out.length)
      out = []
    }
  }
  const samples = Int16Array.from({ length: 85000 }, (_, i) => Math.round(4000 * Math.sin(i * 0.08)))
  for (let offset = 0; offset < samples.length; offset += width) {
    const part = samples.subarray(offset, offset + width)
    await source.accept({ samples: part, speaker: 'other', at: (offset + part.length) / 16 }, false)
  }
  await source.accept(null, false)
  stream.destroy()
  expect(turns).toEqual([122880, 4620])
})
it.each([150, 160, 180])('resolves a transport split after %i speech frames', async (count) => {
  const engine = await engineFromSource(await readFile('node_modules/@pipedog/resampler-wasm/wasm/resampler.wasm'))
  const stream = engine.createStream(16000, 24000, { quality: 'HQ' })
  const detector = new LocalAudio({
    process: async (a) => ({ isSpeech: a[0] ? 1 : 0, notSpeech: a[0] ? 0 : 1 }),
    release: vi.fn(),
    reset_state: vi.fn(),
  })
  const run = convert(detector, stream)
  const pump = new Pump()
  const ends: boolean[] = []
  for (let i = 0; i < count + 17; i++) {
    const frames = [
      { samples: new Int16Array(512).fill(i < count ? 1 : 0), speaker: 'self' as const, at: (i + 1) * 32 },
    ]
    pump.accept(frames)
    const { packets, retained } = await run(frames)
    pump.receive(packets, retained)
    pump.flush(
      () => {},
      () => true,
    )
    if (pump.turns.busy) {
      pump.turns.ack(String(i))
      ends.push(...pump.turns.complete(String(i), '発話').map((l) => !l.capped))
      pump.flush(
        () => {},
        () => true,
      )
    }
  }
  stream.destroy()
  expect(ends).toEqual(count > 160 ? [false, true] : [true])
})
it.each([1, 511, 512, 1536, 2047])('includes %i capture samples after a forced split on finish', async (n) => {
  const engine = await engineFromSource(await readFile('node_modules/@pipedog/resampler-wasm/wasm/resampler.wasm'))
  const stream = engine.createStream(16000, 24000, { quality: 'HQ' })
  const detector = new LocalAudio({
    process: async () => ({ isSpeech: 1, notSpeech: 0 }),
    release: vi.fn(),
    reset_state: vi.fn(),
  })
  const run = convert(detector, stream)
  const first = await run([{ speaker: 'self', at: 5120, samples: new Int16Array(81920).fill(1000) }])
  const trailing = await run([{ speaker: 'self', at: 5120 + n / 16, samples: new Int16Array(n).fill(7000) }])
  const last = await run([], true)
  stream.destroy()
  const packets = [...first.packets, ...trailing.packets, ...last.packets]
  expect(packets.filter((p) => p.commit)).toHaveLength(1)
  expect(packets.reduce((total, p) => total + p.audio.length, 0)).toBe(Math.round((81920 + n) * 1.5))
  expect(packets.at(-1)).toMatchObject({
    commit: true,
    through: 81920 + n,
    meta: { startMs: 0, endMs: Math.round(5120 + n / 16) },
  })
  expect(last.retained).toBe(0)
})
