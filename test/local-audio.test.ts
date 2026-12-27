import { expect, it, vi } from 'vitest'
import { LocalAudio } from '../src/stt/local-audio'
import type { PcmFrame } from '../src/stt/types'

function setup() {
  const model = {
    process: vi.fn(async (samples: Float32Array) => ({ isSpeech: samples[0] ? 1 : 0, notSpeech: samples[0] ? 0 : 1 })),
    reset_state: vi.fn(),
    release: vi.fn(),
  }
  const audio = new LocalAudio(model)
  const input = (count: number, at: number, changes: Partial<PcmFrame> = {}, behind = false) =>
    audio.accept(
      {
        speaker: 'other',
        samples: new Int16Array(count * 512).fill(8192),
        at,
        searchEpoch: 1,
        translationEpoch: 2,
        ...changes,
      },
      behind,
    )
  return { input, model, audio }
}
it('normalizes signed mono PCM and suppresses short sounds and silence', async () => {
  const { input, model } = setup()
  expect(await input(3, 96)).toEqual([])
  expect(await input(0, 608, { samples: new Int16Array(8192) })).toEqual([])
  expect(model.process.mock.calls[0]?.[0][0]).toBe(0.25)
})
it.each([{ speaker: 'self' as const }, { searchEpoch: 2 }, { translationEpoch: 3 }, { at: 3000 }, { at: 1 }])(
  'splits and resets across %j',
  async (change) => {
    const { input, model } = setup()
    await input(5, 160)
    const lines = await input(5, 320, change)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ startMs: 0, endMs: 160, speaker: 'other', searchEpoch: 1, translationEpoch: 2 })
    expect(lines[0]?.audio).toHaveLength(2560)
    expect(model.reset_state).toHaveBeenCalledTimes(2)
  },
)
it('pads only the incomplete tail, preserving actual times and never reusing old samples', async () => {
  const { input } = setup()
  await input(0, 1000, { samples: new Int16Array(2400).fill(-16384) })
  const [line] = await input(5, 1160, { speaker: 'self' })
  expect(line).toMatchObject({ startMs: 850, endMs: 1000 })
  expect(line?.audio[2399]).toBe(-0.5)
  expect(line?.audio[2400]).toBe(0)
  const [next] = await input(4, 1288)
  expect(next?.audio[0]).toBe(0.25)
})
it('caps uninterrupted speech and times the next final independently', async () => {
  const { input } = setup()
  const result = await input(321, 10272, {}, true)
  expect(result.map((x) => [x.startMs, x.endMs])).toEqual([
    [0, 5120],
    [5120, 10240],
  ])
})
it.each([false, true])('combines nearby turns only when behind=%s', async (behind) => {
  const { input } = setup()
  await input(25, 800)
  const lines = await input(0, 1440, { samples: new Int16Array(10240) }, behind)
  expect(lines).toHaveLength(behind ? 0 : 1)
  await input(25, 2240, {}, behind)
  const [out] = await input(0, 3840, { samples: new Int16Array(25600) }, behind)
  expect(out?.startMs).toBe(behind ? 0 : 1312)
})
it('keeps the original capture start across small jitter and splits on accumulated gaps', async () => {
  const { input } = setup()
  await input(5, 160)
  expect(await input(5, 475)).toEqual([])
  const [line] = await input(5, 780)
  expect(line).toMatchObject({ startMs: 0, endMs: 320 })
})
it('does not merge across 300 ms of lost audio', async () => {
  const { input } = setup()
  await input(5, 160)
  const [line] = await input(5, 620)
  expect(line).toMatchObject({ startMs: 0, endMs: 160 })
})
it('does not count padding as speech at a speaker change', async () => {
  const { input } = setup()
  await input(0, 100, { samples: new Int16Array(1600).fill(1000) })
  expect(await input(5, 260, { speaker: 'self' })).toEqual([])
})

it('ends a last utterance without requiring silence or adding time for padding', async () => {
  const { input, audio } = setup()
  await input(0, 150, { samples: new Int16Array(2400).fill(1) })
  expect(await audio.accept(null, false)).toMatchObject([{ startMs: 0, endMs: 150, speaker: 'other' }])
  expect(await audio.accept(null, false)).toEqual([])
})

it.each([{ speaker: 'self' as const }, { searchEpoch: 3 }, { translationEpoch: 5 }])(
  '§137 streams each sample once and commits before %j',
  async (change) => {
    const { input, audio } = setup()
    const parts: { samples: number; commit: boolean }[] = []
    audio.stream = (samples, end) => parts.push({ samples: samples.length, commit: !!end })
    await input(3, 96)
    expect(parts).toEqual([])
    await input(2, 160)
    expect(parts.reduce((sum, p) => sum + p.samples, 0)).toBe(2560)
    expect(parts.some((p) => p.commit)).toBe(false)
    await input(4, 288, change)
    const first = parts.findIndex((p) => p.commit)
    expect(first).toBeGreaterThanOrEqual(0)
    expect(parts.slice(0, first + 1).reduce((sum, p) => sum + p.samples, 0)).toBe(2560)
    expect(parts.slice(first + 1).reduce((sum, p) => sum + p.samples, 0)).toBe(2048)
    await audio.accept(null, false)
    expect(parts.filter((p) => p.commit)).toHaveLength(2)
  },
)
it('§137 excludes false starts and streams speech with the VAD preroll and silence tail', async () => {
  const { input, audio } = setup()
  const raw: number[] = []
  const ends: number[] = []
  audio.stream = (samples, end) => {
    raw.push(...samples)
    if (end) ends.push(end.endMs)
  }
  await input(3, 96)
  await input(0, 608, { samples: new Int16Array(8192) })
  expect(raw).toHaveLength(0)
  await input(0, 928, { samples: new Int16Array(5120) })
  await input(7, 1152)
  const [line] = await input(0, 1664, { samples: new Int16Array(8192) })
  expect(raw).toEqual(Array.from(line!.audio))
  expect(ends).toEqual([1664])
})
