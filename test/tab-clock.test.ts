import { expect, it } from 'vitest'
import { TabClock } from '../src/stt/tab-clock'
import { AudioTimeline } from '../src/stt/timeline'

it('anchors the first received block and keeps small missing blocks despite receipt jitter', () => {
  const clock = new TabClock()
  const raw = new ArrayBuffer(1280)
  new DataView(raw).setInt16(0, -1234, true)
  const first = clock.frame(raw, 640, 1000, 2, 3)
  expect(first.samples[0]).toBe(-1234)
  expect(first).toMatchObject({ speaker: 'other', translationEpoch: 2, searchEpoch: 3, at: 1000 })
  const next = clock.frame(raw, 1920, 1150, 2, 3)
  expect(next.at).toBe(1080)
  for (const precise of [true, false]) {
    const timeline = new AudioTimeline()
    for (const f of [first, next])
      timeline.add(f.samples.length, f.speaker, f.at, f.translationEpoch, f.searchEpoch, precise && f.sampleTimed)
    expect(timeline.wallAt(0.04, 0)).toBe(precise ? 1040 : 1000)
  }
})
it('rejects sample jumps outside the receipt window and repeated blocks', () => {
  const clock = new TabClock()
  const block = new ArrayBuffer(1280)
  clock.frame(block, 0, 1000, 1, 1)
  expect(() => clock.frame(block, 0, 1010, 1, 1)).toThrow()
  expect(() => clock.frame(block, 640 * 100, 1040, 1, 1)).toThrow()
  expect(() => clock.frame(block, 640, 5000, 1, 1)).toThrow()
})

it('uses the correct side of an engine queue drop for each boundary', () => {
  const clock = new TabClock()
  const raw = new ArrayBuffer(1280)
  const timeline = new AudioTimeline()
  for (let i = 0; i < 5; i++) {
    const f = clock.frame(raw, i * 640, 1000 + i * 40, 2, 3)
    if (i !== 3) timeline.add(f.samples.length, f.speaker, f.at, f.translationEpoch, f.searchEpoch, f.sampleTimed)
  }
  expect(timeline.wallEnd(0.08 + 0.04, 0, 0.08)).toBe(1080)
  expect(timeline.wallAt(0.12, 0)).toBe(1120)
  expect(timeline.wallEnd(0.12, 0, 0.12)).toBe(1120)
  expect(timeline.wallEnd(0.16, 0, 0.12)).toBe(1160)
  timeline.reset()
  timeline.add(640, 'self', 1000)
  timeline.add(640, 'other', 1080)
  expect(timeline.wallEnd(0.04, 0, 0)).toBe(1040)
})
