import { expect, it } from 'vitest'
import { VoiceEvidence } from '../src/stt/voice-evidence'

const unit = (i: number) => {
  const v = new Float32Array(256)
  v[i] = 1
  return v
}
const profiles = [
  { name: '自分', self: true, vector: unit(0) },
  { name: '甲', self: false, vector: unit(1) },
  { name: '乙', self: false, vector: unit(2) },
]
const line = { speaker: 'other', startMs: 1100, endMs: 3500 } as const
const windowAt = (startMs: number, vector = unit(1)) => ({
  startMs,
  endMs: startMs + 3000,
  speaker: 'other' as const,
  vector,
})
it('requires independent observations, uses capture time and respects SDK roles', () => {
  const evidence = new VoiceEvidence(profiles)
  evidence.add(windowAt(1000))
  expect(evidence.estimate(line)).toBeUndefined()
  evidence.add(windowAt(4000))
  expect(evidence.estimate(line)).toBe('甲')
  expect(evidence.estimate({ ...line, speaker: 'self' })).toBeUndefined()
  expect(evidence.estimate({ ...line, startMs: 8000, endMs: 9000 })).toBeUndefined()
  evidence.clear()
  expect(evidence.estimate(line)).toBeUndefined()
})
it.each(['duplicate', 'overlap', 'unknown', 'similar', 'conflict'])('abstains for %s', (why) => {
  const evidence = new VoiceEvidence(profiles)
  const mixed = Float32Array.of(...unit(1))
  mixed[1] = mixed[2] = Math.SQRT1_2
  const vector = why === 'unknown' ? unit(3) : why === 'similar' ? mixed : unit(1)
  evidence.add(windowAt(1000, vector))
  evidence.add(
    windowAt(why === 'duplicate' ? 1000 : why === 'overlap' ? 2500 : 4000, why === 'conflict' ? unit(2) : vector),
  )
  expect(evidence.estimate(line)).toBeUndefined()
})
it('does not label a turn that crosses a change of speaker, even if both are SDK other', () => {
  const evidence = new VoiceEvidence(profiles)
  for (const t of [1000, 4000]) evidence.add(windowAt(t))
  for (const t of [7000, 10000]) evidence.add(windowAt(t, unit(2)))
  expect(evidence.estimate({ ...line, startMs: 6000, endMs: 8000 })).toBeUndefined()
  expect(evidence.estimate({ ...line, startMs: 7200, endMs: 9000 })).toBe('乙')
  expect(evidence.estimate(line)).toBe('甲')
})
it.each([
  [0, 2000],
  [2000, 2000],
  [3000, 2500],
  [NaN, 5000],
  [1000, Infinity],
  [5000, 9000],
])('abstains outside observed audio (%s, %s)', (startMs, endMs) => {
  const evidence = new VoiceEvidence(profiles)
  evidence.add(windowAt(1000))
  evidence.add(windowAt(4000))
  expect(evidence.estimate({ ...line, startMs, endMs })).toBeUndefined()
})
it('does not bridge a gap or borrow evidence from a remote turn', () => {
  const evidence = new VoiceEvidence(profiles)
  evidence.add(windowAt(1000))
  evidence.add(windowAt(24000))
  expect(evidence.estimate(line)).toBeUndefined()
  evidence.add(windowAt(27000))
  expect(evidence.estimate({ ...line, startMs: 24500, endMs: 29000 })).toBe('甲')
  expect(evidence.estimate(line)).toBeUndefined()
  expect(evidence.estimate({ ...line, endMs: 29000 })).toBeUndefined()
})

it('abstains on an ambiguous window even beside a strong match', () => {
  const e = new VoiceEvidence(profiles)
  const mixed = unit(1)
  mixed[1] = mixed[2] = Math.SQRT1_2
  e.add(windowAt(0))
  e.add(windowAt(3000, mixed))
  expect(e.estimate({ ...line, startMs: 3500, endMs: 5000 })).toBeUndefined()
})

it('does not give cloud speech the local detector pre-roll allowance', () => {
  const group = new VoiceEvidence(profiles)
  group.add(windowAt(1024))
  group.add(windowAt(4024))
  const short = { ...line, startMs: 800, endMs: 1040 }
  expect(group.estimate(short)).toBeUndefined()
  expect(group.estimate({ ...short, endMs: 3500 })).toBeUndefined()
})

it('§146 distinguishes temporary estimates from a legacy name with the same characters', () => {
  for (const temporary of [true, false]) {
    const name = '一時話者1'
    const evidence = new VoiceEvidence([
      { name, self: false, vector: unit(1), ...(temporary && { expiresAt: Date.now() + 60000 }) },
    ])
    evidence.add(windowAt(1000))
    evidence.add(windowAt(4000))
    expect(evidence.estimate(line)).toEqual(temporary ? { temporary: name } : name)
  }
})
