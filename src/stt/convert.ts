import type { RubatoStream } from '@pipedog/resampler-wasm/engine'
import type { LocalAudio } from './local-audio'
import type { PcmFrame, SttText } from './types'
export type Packet = {
  through: number
  audio: Int16Array
  meta: Omit<SttText, 'text'> & { capped?: true }
  commit: boolean
}
export function convert(detector: LocalAudio, stream: RubatoStream) {
  let packets: Packet[] = []
  let input = 0
  let output = 0
  detector.stream = (samples, end, meta) => {
    const pcm = Int16Array.from(samples, (x) => x * 32768)
    const first = pcm.length ? stream.processSamples(pcm) : new Int16Array()
    const tail = end ? stream.flushSamples() : new Int16Array()
    const audio = new Int16Array(first.length + tail.length)
    audio.set(first)
    audio.set(tail, first.length)
    input += pcm.length
    output += audio.length
    if (end) {
      if (output !== Math.round(input * 1.5)) throw Error()
      input = output = 0
    }
    const { speaker, startMs, endMs, translationEpoch, searchEpoch } = meta
    packets.push({
      through:
        detector.consumed - (end ? 0 : detector.retainedSamples - samples.length) - input + Math.ceil((output * 2) / 3),
      audio,
      meta: {
        ...(end?.capped && { capped: true }),
        speaker,
        startMs,
        endMs,
        ...(translationEpoch !== undefined && { translationEpoch }),
        ...(searchEpoch !== undefined && { searchEpoch }),
      },
      commit: !!end,
    })
  }
  return async (frames: PcmFrame[], flush = false) => {
    packets = []
    for (const f of frames) await detector.accept(f, false)
    if (flush) await detector.accept(null, false)
    return { packets, retained: detector.retainedSamples + input - Math.ceil((output * 2) / 3) }
  }
}
