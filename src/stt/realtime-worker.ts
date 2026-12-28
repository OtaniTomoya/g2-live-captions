import { engineFromSource } from '@pipedog/resampler-wasm/engine'
import resampler from '@pipedog/resampler-wasm/resampler.wasm?url'
import { convert } from './convert'
import { packaged, speechDetector } from './speech-detector'
import type { PcmFrame } from './types'

async function init() {
  const engine = await engineFromSource(await packaged(resampler))
  const detector = await speechDetector()
  const stream = engine.createStream(16000, 24000, { quality: 'HQ' })
  return convert(detector, stream)
}
void init()
  .then((run) => {
    self.onmessage = async ({ data }: MessageEvent<PcmFrame[]>) => {
      try {
        const output = await run(data, !data.length)
        self.postMessage(output, { transfer: output.packets.map((p) => p.audio.buffer) })
      } catch {
        self.postMessage(null)
      }
    }
    self.postMessage('ready')
  })
  .catch(() => self.postMessage(null))
