import { expect, it, vi } from 'vitest'
import { VoiceSamples } from '../src/stt/voice-samples'

const quiet = new Int16Array(512 * 63)
function vector(i = 0) {
  const v = new Float32Array(256)
  v[i] = 2
  return v
}
it.each([true, false])('requires full accepted speech and normalizes, self=%s', async (self) => {
  const embed = vi.fn(async (samples: Float32Array) => {
    expect(samples.length).toBe(48000)
    expect(samples.every((x) => x === 0.125)).toBe(true)
    return vector()
  })
  const capture = new VoiceSamples(self, async (frame) => (frame[0] === 0 ? 0 : 1), embed)
  expect(await capture.push(quiet)).toBe(0)
  for (const level of [0, 1, 32767, -32768]) expect(await capture.push(new Int16Array(512 * 100).fill(level))).toBe(0)
  const target = (self ? 90 : 15) * 16000
  const data = new Int16Array(Math.ceil(target / 512) * 512).fill(4096)
  expect(await capture.push(data.subarray(0, 137))).toBe(0)
  expect(await capture.push(data.subarray(137, -1))).toBe(target / 16000 - 1)
  const result = await capture.push(data.subarray(-1))
  expect(result).toEqual(vector().map((x) => x / 2))
  expect(embed).toHaveBeenCalledTimes(self ? 30 : 5)
})
it.each([0, 1])('rejects ambient noise or speech during calibration %s', async (score) => {
  const c = new VoiceSamples(
    false,
    async () => score,
    async () => vector(),
  )
  expect(await c.push(quiet.slice().fill(score ? 0 : 512))).toBe('noise')
})
it('rejects weak relative levels and inconsistent embeddings', async () => {
  let i = 0
  const c = new VoiceSamples(
    false,
    async (f) => ((f[0] ?? 0) > 0.01 ? 1 : 0),
    async () => vector(i++),
  )
  expect(await c.push(quiet.slice().fill(250))).toBe(0)
  expect(await c.push(new Int16Array(512 * 50).fill(600))).toBe(0)
  expect(await c.push(new Int16Array(512 * 470).fill(2000))).toBe('mixed')
})
it.each([true, false])('rejects two independent groups even when both are near their mean, self=%s', async (self) => {
  let n = 0
  const c = new VoiceSamples(
    self,
    async (frame) => (frame[0] ? 1 : 0),
    async () => vector(n++ < (self ? 15 : 3) ? 0 : 1),
  )
  await c.push(quiet)
  expect(await c.push(new Int16Array(512 * (self ? 2813 : 469)).fill(4096))).toBe('mixed')
})
