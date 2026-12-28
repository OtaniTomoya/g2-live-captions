import type { LocalAudio, Segment } from './local-audio'
import type { PcmFrame } from './types'

export type Chunk = Segment & { through: number; from: number }

/** The detector can discard silence before and between segments. Positions refer
 * to original capture samples, never to padded or encoded audio. */
export function segmentSpeech(detector: LocalAudio) {
  let pending: Chunk | undefined
  let chunks: Chunk[] = []
  let streamed = 0
  detector.boundary = (continued, tail, endMs) => {
    if (!pending) throw Error()
    if (!continued) delete pending.capped
    if (tail?.length && endMs !== undefined) {
      const audio = new Float32Array(pending.audio.length + tail.length)
      audio.set(pending.audio)
      audio.set(tail, pending.audio.length)
      pending = { ...pending, audio, through: detector.consumed, endMs }
    }
    chunks.push(pending)
    pending = undefined
  }
  detector.stream = (samples, line) => {
    streamed += samples.length
    if (!line) return
    const through = detector.consumed
    const chunk = { ...line, through, from: through - streamed, audio: line.audio.subarray(0, streamed) }
    streamed = 0
    if (line.capped) pending = chunk
    else chunks.push(chunk)
  }
  return async (frames: PcmFrame[]) => {
    chunks = []
    for (const frame of frames) await detector.accept(frame, false)
    if (!frames.length) await detector.accept(null, false)
    const releaseTo = pending?.from ?? detector.consumed - detector.retainedSamples - streamed
    return { chunks, releaseTo }
  }
}
