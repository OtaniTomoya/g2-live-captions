import { expect, it, vi } from 'vitest'
import { segmentSpeech } from '../src/stt/gemini-segments'
import { HeldAudio } from '../src/stt/handoff'
import { LocalAudio } from '../src/stt/local-audio'

it.each([80, 160, 320, 511, 512, 640, 8192, 32768])('held audio and sent samples at width %i', async (width) => {
  const detector = new LocalAudio({
    process: async (a) => ({ isSpeech: a[0] ? 1 : 0, notSpeech: a[0] ? 0 : 1 }),
    release: vi.fn(),
    reset_state: vi.fn(),
  })
  const run = segmentSpeech(detector)
  const held = new HeldAudio()
  const samples = new Int16Array(512 * 420 + 177)
  samples.fill(101, 512 * 18, 512 * 181)
  samples.fill(202, 512 * 204, 512 * 354)
  samples.fill(303, 512 * 400)
  const marked = []
  let released = 0
  for (let i = 0; i < samples.length + width; i += width) {
    const part = samples.subarray(i, i + width)
    const batch = part.length ? [{ samples: part, at: (i + part.length) / 16, speaker: 'other' as const }] : []
    held.add(batch)
    const { chunks, releaseTo } = await run(batch)
    for (const chunk of chunks) {
      expect(chunk.from).toBeGreaterThanOrEqual(released)
      expect(chunk.through).toBeLessThanOrEqual(releaseTo)
      held.release(chunk.from - released)
      expect(held.samples).toBe(Math.min(i + part.length, samples.length) - chunk.from)
      const copy = Int16Array.from(chunk.audio, (v) => v * 32768)
      expect(Buffer.from(copy.buffer).equals(Buffer.from(samples.slice(chunk.from, chunk.through).buffer))).toBe(true)
      held.release(copy.length)
      released = chunk.through
      marked.push([chunk.from, chunk.through, !!chunk.capped])
    }
    held.release(releaseTo - released)
    released = releaseTo
    expect(held.samples).toBeLessThan(512 * 180)
  }
  expect(marked).toEqual([
    [512 * 10, 512 * 170, true],
    [512 * 170, 512 * 197, false],
    [512 * 197, 512 * 357, false],
    [512 * 392, samples.length, false],
  ])
  expect(held.samples).toBe(0)
})
it.each(['speaker', 'searchEpoch', 'translationEpoch'] as const)('resolves the cap on %s change', async (field) => {
  const detector = new LocalAudio({
    process: async () => ({ isSpeech: 1, notSpeech: 0 }),
    release: vi.fn(),
    reset_state: vi.fn(),
  })
  const run = segmentSpeech(detector)
  const first = {
    samples: new Int16Array(512 * 160),
    speaker: 'self' as const,
    at: 5120,
    searchEpoch: 1,
    translationEpoch: 1,
  }
  const second = { ...first, at: 5320, samples: new Int16Array(3200), [field]: field === 'speaker' ? 'other' : 2 }
  expect(await run([first])).toEqual({ chunks: [], releaseTo: 0 })
  const before = await run([second])
  expect(before.releaseTo).toBe(81920)
  expect(before.chunks).toHaveLength(1)
  expect(before.chunks[0]?.capped).toBeUndefined()
  expect(before.chunks[0]?.[field]).toBe(first[field])
  const after = await run([])
  expect(after.releaseTo).toBe(85120)
  expect(after.chunks[0]?.from).toBe(81920)
  expect(after.chunks[0]?.audio.length).toBe(3200)
  expect(after.chunks[0]?.[field]).toBe(second[field])
})
it.each([1, 511, 512, 1536, 2047])('keeps %i samples at tap after cap', async (n) => {
  const run = segmentSpeech(
    new LocalAudio({ process: async () => ({ isSpeech: 1, notSpeech: 0 }), release: vi.fn(), reset_state: vi.fn() }),
  )
  await run([{ speaker: 'self', at: 5120, samples: new Int16Array(81920).fill(123) }])
  await run([{ speaker: 'self', at: 5120 + n / 16, samples: new Int16Array(n).fill(999) }])
  const { chunks, releaseTo } = await run([])
  expect(chunks).toHaveLength(1)
  expect(chunks[0]?.audio.length).toEqual(81920 + n)
  expect(chunks[0]?.audio.at(-1)).toEqual(999 / 32768)
  expect(releaseTo).toBe(81920 + n)
})
it.each([9, 10, 15])('keeps capped speech after %i silence frames before tap', async (n) => {
  const run = segmentSpeech(
    new LocalAudio({
      process: async (a) => ({ isSpeech: a[0] ? 1 : 0, notSpeech: a[0] ? 0 : 1 }),
      reset_state: vi.fn(),
      release: vi.fn(),
    }),
  )
  const data = new Int16Array((160 + n) * 512 + 137)
  data.fill(123, 0, 81920)
  data.fill(234, -137)
  await run([{ speaker: 'self', at: data.length / 16, samples: data }])
  const { chunks, releaseTo } = await run([])
  expect(chunks).toHaveLength(1)
  expect(chunks[0]?.through).toBe(releaseTo)
  expect(Buffer.from(Int16Array.from(chunks[0]!.audio, (x) => x * 32768).buffer).equals(Buffer.from(data.buffer))).toBe(
    true,
  )
})
