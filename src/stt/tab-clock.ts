import { PcmDecoder, SAMPLE_RATE } from '../audio/input'
import { audioReceiptMs, audioSamples } from '../browser-protocol'
import type { PcmFrame } from './types'

/** Per approved channel, after openAudio has authenticated and checked block size and offset. */
export class TabClock {
  private readonly decoder = new PcmDecoder()
  private origin: number | undefined
  private next = 0

  frame(pcm: ArrayBuffer, offset: number, received: number, translationEpoch: number, searchEpoch: number): PcmFrame {
    const elapsed = (offset * 1000) / SAMPLE_RATE
    this.origin ??= received - elapsed
    const at = this.origin + elapsed
    if (offset < this.next || Math.abs(at - received) > audioReceiptMs) throw Error()
    this.next = offset + audioSamples
    return { samples: this.decoder.decode(pcm), speaker: 'other', at, translationEpoch, searchEpoch, sampleTimed: true }
  }
}
