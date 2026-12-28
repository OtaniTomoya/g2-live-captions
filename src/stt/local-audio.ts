import { FrameProcessor, type FrameProcessorEvent } from '@ricky0123/vad-web/dist/frame-processor'
import { Message } from '@ricky0123/vad-web/dist/messages'
import type { Model } from '@ricky0123/vad-web/dist/models/common'
import type { PcmFrame, SttText } from './types'

export type Segment = Omit<SttText, 'text'> & { audio: Float32Array; capped?: true }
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
  private onset = 0
  reportOnset = false
  private padding = 0
  consumed = 0
  get retainedSamples() {
    return this.used + this.detector.audioBuffer.length * size - this.streamed
  }
  stream?: (samples: Float32Array, end: Segment | undefined, meta: Omit<SttText, 'text'>) => void
  private streamed = 0
  private remaining = 0
  boundary?: (continued: boolean, tail?: Float32Array, endMs?: number) => void
  private resolveBoundary(continued: boolean, tail?: Float32Array) {
    if (!this.remaining) return
    this.remaining = 0
    this.boundary?.(continued, tail, Math.round(this.end))
  }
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
    let capped = false
    const collect = (event: FrameProcessorEvent) => {
      if (event.msg === Message.SpeechStart) this.onset = Math.round(this.end + this.padding / 16 - 32)
      if (!('audio' in event) || !this.previous) return
      const { speaker, searchEpoch, translationEpoch } = this.previous
      const line: Segment = {
        audio: event.audio,
        ...(this.reportOnset && { voiceStartMs: this.onset }),
        ...(capped && { capped: true as const }),
        speaker,
        startMs: Math.round(this.end - (event.audio.length - this.padding) / 16),
        endMs: Math.round(this.end),
        ...(searchEpoch !== undefined && { searchEpoch }),
        ...(translationEpoch !== undefined && { translationEpoch }),
      }
      this.stream?.(line.audio.subarray(this.streamed, line.audio.length - this.padding), line, line)
      this.streamed = 0
      segments.push(line)
    }
    const flush = async () => {
      const full = this.tail
      this.tail = new Float32Array(size)
      this.used = 0
      await this.detector.process(full, collect)
      if (this.remaining) {
        if (this.detector.speechRealStartFired) this.resolveBoundary(true)
        else if (!this.detector.speaking && this.remaining <= 1) this.resolveBoundary(false)
        else this.remaining = Math.max(1, this.remaining - 1)
      }
      if (this.detector.audioBuffer.length >= 160) {
        if (this.boundary && this.detector.speechRealStartFired)
          this.remaining = this.detector.redemptionFrames - this.detector.redemptionCounter
        capped = true
        this.detector.endSegment(collect)
        capped = false
      } else if (this.stream && !this.padding && this.detector.speechRealStartFired) {
        const { speaker, searchEpoch, translationEpoch } = this.previous!
        const meta = {
          speaker,
          ...(searchEpoch !== undefined && { searchEpoch }),
          ...(translationEpoch !== undefined && { translationEpoch }),
          startMs: Math.round(this.end - (this.detector.audioBuffer.length * size - this.padding) / 16),
          endMs: Math.round(this.end),
        }
        for (let i = this.streamed / size; i < this.detector.audioBuffer.length; i++) {
          this.stream(this.detector.audioBuffer[i]!.frame, undefined, meta)
          this.streamed += size
        }
      }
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
      // A tap or source boundary can interrupt a continuation before the
      // detector has enough samples to classify it as independent speech.
      if (this.remaining) {
        const frames = this.detector.audioBuffer
        const tail = new Float32Array(frames.length * size + this.used)
        frames.forEach(({ frame }, i) => {
          tail.set(frame, i * size)
        })
        tail.set(this.tail.subarray(0, this.used), frames.length * size)
        this.resolveBoundary(false, tail)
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
      this.consumed++
      this.tail[this.used++] = (frame.samples[i] ?? 0) / 32768
      this.end += 1 / 16
      if (this.used === size) await flush()
    }
    return segments
  }
}
