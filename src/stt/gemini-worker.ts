import { segmentSpeech } from './gemini-segments'
import { speechDetector } from './speech-detector'
import type { PcmFrame } from './types'

void speechDetector()
  .then(segmentSpeech)
  .then((run) => {
    self.onmessage = async ({ data }: MessageEvent<PcmFrame[]>) => {
      try {
        const output = await run(data)
        self.postMessage(output, { transfer: output.chunks.map((c) => c.audio.buffer) })
      } catch {
        self.postMessage(null)
      }
    }
    self.postMessage('ready')
  })
  .catch(() => self.postMessage(null))
