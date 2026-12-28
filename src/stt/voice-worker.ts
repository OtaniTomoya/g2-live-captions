import wasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url'
import * as ort from 'onnxruntime-web/wasm'
import { packaged } from './speech-detector'

async function probe(bytes: ArrayBuffer) {
  const wasm = await packaged(wasmUrl)
  self.fetch = async () => {
    throw new Error()
  }
  ort.env.wasm.numThreads = 1
  ort.env.wasm.wasmPaths = {}
  ort.env.wasm.wasmBinary = new Uint8Array(wasm)
  const session = await ort.InferenceSession.create(new Uint8Array(bytes), { executionProviders: ['wasm'] })
  try {
    async function tone(frequency: number) {
      const samples = Float32Array.from({ length: 16000 }, (_, i) => 0.3 * Math.sin(i * frequency))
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
    // Reference pair from the pinned model with ORT Web WASM 1.31.1.
    const a = await tone(0.08)
    const b = await tone(0.23)
    const x = Math.hypot(...a)
    const y = Math.hypot(...b)
    const similarity = a.reduce((sum, v, i) => sum + v * (b[i] ?? 0), 0) / (x * y)
    return Math.abs(x - 1.04463) < 0.05 && Math.abs(y - 0.93545) < 0.05 && Math.abs(similarity - 0.7306) < 0.05
  } finally {
    await session.release()
  }
}
self.onmessage = ({ data }: MessageEvent<ArrayBuffer>) =>
  void probe(data).then(
    (ok) => self.postMessage(ok),
    () => self.postMessage(false),
  )
