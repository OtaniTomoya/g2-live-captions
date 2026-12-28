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

import { LocalAudio } from '../src/stt/local-audio'
import { VoiceEvidence } from '../src/stt/voice-evidence'

const evidence = () =>
  new VoiceEvidence([
    { name: '登録者', self: false, vector: Float32Array.from({ length: 256 }, (_, i) => Number(i === 0)) },
  ])
it.each(['speaker', 'clip'])('refuses a final spanning a brief %s boundary between completed windows', async (why) => {
  const { windows } = fixture()
  const pause = why === 'speaker' ? 160 : 32
  const frames = [
    frame(3008, 48128),
    frame(3008 + pause, pause * 16, why === 'clip' ? 32767 : 3000, why === 'clip' ? 'other' : 'self'),
    frame(6016 + pause, 48128),
  ]
  const group = evidence()
  const items = await windows.push(frames, false)
  expect(items).toHaveLength(2)
  for (const item of items) group.add(item)
  expect(group.estimate({ speaker: 'other', startMs: 2800, endMs: 3400 })).toBeUndefined()
})
it('aligns an actual LocalAudio final including VAD pre-roll to the first two voiced windows', async () => {
  const detector = {
    reset_state: vi.fn(),
    release: vi.fn(),
    process: async (pcm: Float32Array) => ({ isSpeech: pcm[0] ? 1 : 0, notSpeech: pcm[0] ? 0 : 1 }),
  }
  const local = new LocalAudio(detector)
  local.reportOnset = true
  const windows = new VoiceWindows(detector, fixture().embed)
  const frames = [frame(1024, 16384, 0), frame(8032, 112128), frame(9056, 16384, 0)]
  const segments = []
  for (const f of frames) segments.push(...(await local.accept(f, false)))
  const group = evidence()
  for (const w of await windows.push(frames, false)) group.add(w)
  expect(segments[0]!.startMs).toBeLessThan(1024)
  expect(segments[0]!.voiceStartMs).toBe(1024)
  expect(group.estimate({ ...segments[0]!, startMs: segments[0]!.voiceStartMs! })).toBe('登録者')
  expect(group.estimate({ speaker: 'other', startMs: 800, endMs: 1000 })).toBeUndefined()
})
