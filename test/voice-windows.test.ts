import { expect, it, vi } from 'vitest'
import { VoiceWindows } from '../src/stt/voice-windows'

function fixture() {
  const detector = { reset_state: vi.fn(), process: async () => ({ isSpeech: 1, notSpeech: 0 }) }
  const embed = vi.fn(async (audio: Float32Array) => {
    expect(audio).toHaveLength(48000)
    expect(audio.every((x) => x === audio[0])).toBe(true)
    const v = new Float32Array(256)
    v[0] = 2
    return v
  })
  return { windows: new VoiceWindows(detector, embed), embed, detector }
}
function frame(at: number, n: number, x = 3000, speaker: 'self' | 'other' = 'other') {
  return { at, samples: new Int16Array(n).fill(x), speaker }
}
it('keeps exact sample offsets through non-aligned VAD blocks', async () => {
  const { windows, embed } = fixture()
  const result = await windows.push([frame(1001, 16), frame(7016, 96240)], false)
  expect(result.map((w) => [w.startMs, w.endMs, w.vector[0]])).toEqual([
    [1000, 4000, 1],
    [4000, 7000, 1],
  ])
  expect(embed).toHaveBeenCalledTimes(2)
})
it.each(['reset', 'role', 'gap', 'clip', 'silence'] as const)('never joins voices across %s', async (why) => {
  const { windows } = fixture()
  await windows.push([frame(2600, 25600)], false)
  const at = why === 'gap' ? 3100 : 2600
  const padding = why === 'clip' || why === 'silence' ? 512 * 16 : 0
  const result = await windows.push(
    [
      ...(padding ? [frame(at + 512, padding, why === 'clip' ? 32767 : 0)] : []),
      frame(at + padding / 16 + 1600, 25600, -3000, why === 'role' ? 'self' : 'other'),
    ],
    why === 'reset',
  )
  expect(result).toEqual([])
})
