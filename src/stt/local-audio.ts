import { FrameProcessor, type FrameProcessorEvent } from '@ricky0123/vad-web/dist/frame-processor'
import type { Model } from '@ricky0123/vad-web/dist/models/common'
import type { PcmFrame, SttText } from './types'

export type Segment = Omit<SttText, 'text'> & { audio: Float32Array }
export type LocalRequest =
  | { files: Record<string, ArrayBuffer>; language: string; probe: boolean }
  | { frames: PcmFrame[]; behind: boolean; finish?: true }

const size = 512
/** Keep raw capture boundaries outside the speech detector, which knows only samples. */
export class LocalAudio {
  private readonly detector: FrameProcessor
  private tail = new Float32Array(size)
  private used = 0
  private previous: PcmFrame | undefined
  private end = 0
  private padding = 0
  constructor(model: Model) {
    this.detector = new FrameProcessor(
      model.process,
      model.reset_state,
      {
        positiveSpeechThreshold: 0.5,
        negativeSpeechThreshold: 0.35,
        minSpeechMs: 128,
        redemptionMs: 512,
        preSpeechPadMs: 256,
        submitUserSpeechOnPause: false,
      },
      32,
    )
    this.detector.resume()
  }
  async accept(frame: PcmFrame | null, behind: boolean) {
    const segments: Segment[] = []
    const collect = (event: FrameProcessorEvent) => {
      if (!('audio' in event) || !this.previous) return
      const { speaker, searchEpoch, translationEpoch } = this.previous
      segments.push({
        audio: event.audio,
        speaker,
        startMs: Math.round(this.end - (event.audio.length - this.padding) / 16),
        endMs: Math.round(this.end),
        ...(searchEpoch !== undefined && { searchEpoch }),
        ...(translationEpoch !== undefined && { translationEpoch }),
      })
    }
    const flush = async () => {
      const full = this.tail
      this.tail = new Float32Array(size)
      this.used = 0
      await this.detector.process(full, collect)
      if (this.detector.audioBuffer.length >= 160) this.detector.endSegment(collect)
    }
    const old = this.previous
    const start = frame ? frame.at - frame.samples.length / 16 : 0
    if (
      old &&
      (!frame ||
        old.speaker !== frame.speaker ||
        old.searchEpoch !== frame.searchEpoch ||
        old.translationEpoch !== frame.translationEpoch ||
        frame.at < old.at ||
        Math.abs(start - this.end) >= 250)
    ) {
      if (this.used && this.detector.speechFrameCount >= this.detector.minSpeechFrames) {
        this.padding = size - this.used
        await flush()
      }
      this.detector.endSegment(collect)
      this.tail = new Float32Array(size)
      this.used = 0
      this.padding = 0
      this.end = start
    }
    if (!frame) {
      this.previous = undefined
      return segments
    }
    if (!old) this.end = start
    this.previous = frame
    this.detector.setOptions({ redemptionMs: behind ? 1600 : 512 })
    for (let i = 0; i < frame.samples.length; i++) {
      this.tail[this.used++] = (frame.samples[i] ?? 0) / 32768
      this.end += 1 / 16
      if (this.used === size) await flush()
    }
    return segments
  }
}
