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
      // The detector retains only its pre-roll during silence. Preserve that
      // elapsed silence before the suffix when a tap cuts short the boundary.
      const length = detector.consumed - pending.from
      if (length < pending.audio.length + tail.length || length > 16000 * 11) throw Error()
      const audio = new Float32Array(length)
      audio.set(pending.audio)
      audio.set(tail, length - tail.length)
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
