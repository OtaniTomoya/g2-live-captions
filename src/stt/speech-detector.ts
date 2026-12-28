import { Silero } from '@ricky0123/vad-web/dist/models/silero'
import vadUrl from '@ricky0123/vad-web/dist/silero_vad_v6.onnx?url'
import wasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url'
import * as ort from 'onnxruntime-web/wasm'
import { LocalAudio } from './local-audio'
export async function packaged(path: string) {
  const url = new URL(path, import.meta.url)
  if (url.origin !== self.location.origin) throw new Error()
  const res = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' })
  if (!res.ok) throw new Error()
  return res.arrayBuffer()
}
export async function speechDetector() {
  const wasm = await packaged(wasmUrl)
  const vad = await packaged(vadUrl)
  self.fetch = async () => {
    throw new Error()
  }
  ort.env.wasm.numThreads = 1
  ort.env.wasm.wasmPaths = {}
  ort.env.wasm.wasmBinary = new Uint8Array(wasm)
  return new LocalAudio(await Silero.new(ort, async () => vad))
}
