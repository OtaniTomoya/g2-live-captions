import { Silero } from '@ricky0123/vad-web/dist/models/silero'
import vadUrl from '@ricky0123/vad-web/dist/silero_vad_v6.onnx?url'
import wasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url'
import * as ort from 'onnxruntime-web/wasm'
import { packaged } from './speech-detector'
import type { PcmFrame } from './types'
import { VoiceSamples } from './voice-samples'
import { VoiceWindows } from './voice-windows'

let live: VoiceWindows | undefined
let capture: VoiceSamples | undefined
async function processInput(
  input:
    | ArrayBuffer
    | { bytes: ArrayBuffer; self: boolean }
    | { bytes: ArrayBuffer; live: true }
    | { frames: PcmFrame[]; reset: boolean }
    | Int16Array,
) {
  if ('frames' in input) {
    if (!live) throw new Error()
    return live.push(input.frames, input.reset)
  }
  if (input instanceof Int16Array) {
    if (!capture) throw new Error()
    return capture.push(input)
  }
  const bytes = input instanceof ArrayBuffer ? input : input.bytes
  const vad = input instanceof ArrayBuffer ? null : await packaged(vadUrl)
  const wasm = await packaged(wasmUrl)
  self.fetch = async () => {
    throw new Error()
  }
  ort.env.wasm.numThreads = 1
  ort.env.wasm.wasmPaths = {}
  ort.env.wasm.wasmBinary = new Uint8Array(wasm)
  const session = await ort.InferenceSession.create(new Uint8Array(bytes), { executionProviders: ['wasm'] })
  const embed = async (samples: Float32Array) => {
    const { embs } = await session.run({ waveform: new ort.Tensor('float32', samples, [1, samples.length]) })
    if (
      !(
        !!embs &&
        embs.dims.length === 2 &&
        embs.dims[0] === 1 &&
        embs.dims[1] === 256 &&
        embs.data instanceof Float32Array &&
        embs.data.length === 256 &&
        embs.data.every(Number.isFinite) &&
        Math.hypot(...embs.data) > 0
      )
    )
      throw new Error()
    return embs.data.slice()
  }
  async function compatible() {
    const tone = (frequency: number) =>
      embed(Float32Array.from({ length: 16000 }, (_, i) => 0.3 * Math.sin(i * frequency)))
    // Reference pair from the pinned model with ORT Web WASM 1.31.1.
    const a = await tone(0.08)
    const b = await tone(0.23)
    const x = Math.hypot(...a)
    const y = Math.hypot(...b)
    const similarity = a.reduce((sum, v, i) => sum + v * (b[i] ?? 0), 0) / (x * y)
    return Math.abs(x - 1.04463) < 0.05 && Math.abs(y - 0.93545) < 0.05 && Math.abs(similarity - 0.7306) < 0.05
  }
  if (vad && !(input instanceof ArrayBuffer)) {
    const detector = await Silero.new(ort, async () => vad)
    if ('live' in input) {
      if (!(await compatible())) throw new Error()
      live = new VoiceWindows(detector, embed)
    } else capture = new VoiceSamples(input.self, async (frame) => (await detector.process(frame)).isSpeech, embed)
    return 'ready'
  }
  try {
    return await compatible()
  } finally {
    await session.release()
  }
}
self.onmessage = ({ data }: MessageEvent<Parameters<typeof processInput>[0]>) =>
  void processInput(data).then(
    (ok) => self.postMessage(ok),
    () => self.postMessage(false),
  )
