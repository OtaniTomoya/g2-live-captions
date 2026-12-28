import type { Model } from '@ricky0123/vad-web/dist/models/common'
import type { PcmFrame } from './types'
import type { VoiceWindow } from './voice-evidence'
import { normalizeVoice } from './voice-samples'

// Called serially in the worker. Reset only after the preceding detector call settles.
export class VoiceWindows {
  private frame = new Float32Array(512)
  private speech = new Float32Array(48000)
  private used = 0
  private voiced = 0
  private start = 0
  private end = 0
  private sequence = 0
  private quiet = 0
  private lead = 0
  private silence = 0
  private previous: Pick<PcmFrame, 'speaker' | 'at'> | undefined
  constructor(
    private detector: Pick<Model, 'process' | 'reset_state'>,
    private embed: (pcm: Float32Array) => Promise<Float32Array>,
  ) {}
  private discard() {
    this.speech.fill(0)
    this.voiced = this.silence = 0
  }
  async push(frames: PcmFrame[], reset: boolean) {
    const windows: VoiceWindow[] = []
    for (const { samples, at, speaker } of frames) {
      if (!Number.isFinite(at)) throw new Error()
      const from = at - samples.length / 16
      const old = this.previous
      if (reset || !old || old.speaker !== speaker || at < old.at || Math.abs(from - this.end) >= 250) {
        this.sequence++
        this.detector.reset_state()
        this.discard()
        this.used = this.quiet = this.lead = 0
        this.end = from
        reset = false
      }
      this.previous = { at, speaker }
      for (const sample of samples) {
        this.frame[this.used++] = sample / 32768
        this.end += 1 / 16
        if (this.used < 512) continue
        this.used = 0
        const { isSpeech } = await this.detector.process(this.frame)
        if (!Number.isFinite(isSpeech)) throw new Error()
        const clipped = this.frame.some((x) => Math.abs(x) >= 0.999)
        if (clipped || isSpeech < 0.5 || this.frame.reduce((sum, x) => sum + x * x, 0) < 512 * 0.005 ** 2) {
          this.quiet = !clipped && isSpeech < 0.5 ? Math.min(256, this.quiet + 32) : 0
          this.silence += 32
          if (clipped || this.silence >= 512) {
            this.sequence++
            this.discard()
          }
          continue
        }
        this.silence = 0
        if (!this.voiced || this.end - this.start > 4500) {
          this.discard()
          this.start = this.end - 32
          this.lead = this.quiet
        }
        this.quiet = 0
        const n = Math.min(512, 48000 - this.voiced)
        this.speech.set(this.frame.subarray(0, n), this.voiced)
        this.voiced += n
        if (this.voiced < 48000) continue
        const vector = normalizeVoice(await this.embed(this.speech))
        const endMs = this.end - (512 - n) / 16
        windows.push({ sequence: this.sequence, vector, startMs: this.start, endMs, speaker, lead: this.lead })
        this.lead = 0
        this.discard()
        this.start = endMs
        this.voiced = 512 - n
        this.speech.set(this.frame.subarray(n))
      }
    }
    return windows
  }
}
