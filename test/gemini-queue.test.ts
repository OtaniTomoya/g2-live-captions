import { expect, it, vi } from 'vitest'
import { SpeechBatch } from '../src/stt/gemini-queue'
import { segmentSpeech } from '../src/stt/gemini-segments'
import { LocalAudio } from '../src/stt/local-audio'
import type { PcmFrame } from '../src/stt/types'

it.each([80, 511, 1024, 6400, 32768])('interruptions with capture width %i', async (width) => {
  const run = segmentSpeech(
    new LocalAudio({
      process: async (a) => ({ isSpeech: a[0] ? 1 : 0, notSpeech: a[0] ? 0 : 1 }),
      release: vi.fn(),
      reset_state: vi.fn(),
    }),
  )
  const pcm = new Int16Array(512 * 120)
  pcm.fill(111, 512 * 12, 512 * 33)
  pcm.fill(222, 512 * 64, 512 * 80)
  pcm.fill(333, 512 * 112)
  const frames: PcmFrame[] = []
  for (let i = 0; i < pcm.length; i += width) {
    const samples = pcm.subarray(i, i + width)
    frames.push({ samples, at: (i + samples.length) / 16, speaker: 'self' as const })
  }
  const batch = await run(frames)
  expect(batch.chunks).toHaveLength(2)
  for (const step of ['worker', 'reservation1', 'dispatch1', 'reservation2', 'dispatch2', 'finish']) {
    const queue = new SpeechBatch()
    queue.begin(frames)
    expect(() => queue.begin(frames)).toThrow()
    let expected = 0
    let sent = 0
    let received = 0
    const held: number[] = []
    function disconnect() {
      for (const f of queue.close()) held.push(...f.samples)
      expect(queue.close()).toEqual([])
    }
    if (step === 'worker') disconnect()
    const result = queue.consume(
      batch,
      async (chunk, dispatch) => {
        expected = chunk.from
        if (step === 'reservation' + (sent + 1)) disconnect()
        dispatch()
        sent++
        expected = chunk.through
        if (step === 'dispatch' + sent) disconnect()
        return sent
      },
      (_, n) => {
        expect(n).toBe(++received)
      },
    )
    if (step === 'finish') {
      await result
      expect(queue.busy).toBe(false)
      queue.begin([])
      await queue.consume(
        await run([]),
        async (_, dispatch) => {
          dispatch()
          return ++sent
        },
        (_, n) => {
          expect(n).toBe(++received)
        },
      )
      expect(received).toBe(3)
      expect(queue.buffered).toBe(0)
      continue
    }
    await expect(result).rejects.toThrow()
    expect(received).toBe(step.startsWith('dispatch') ? sent - 1 : sent)
    expect(queue.lost > 0).toBe(step.startsWith('dispatch'))
    expect(Buffer.from(Int16Array.from(held).buffer).equals(Buffer.from(pcm.slice(expected).buffer))).toBe(true)
  }
})
