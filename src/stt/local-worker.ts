import { env, LogLevel, pipeline } from '@huggingface/transformers'
import { Silero } from '@ricky0123/vad-web/dist/models/silero'
import vadUrl from '@ricky0123/vad-web/dist/silero_vad_v6.onnx?url'
import wasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url'
import * as ort from 'onnxruntime-web/wasm'
import { LocalAudio, type LocalRequest } from './local-audio'
import type { SttText } from './types'

async function packaged(path: string) {
  const url = new URL(path, import.meta.url)
  if (url.origin !== self.location.origin) throw new Error()
  const res = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' })
  if (!res.ok) throw new Error()
  return res.arrayBuffer()
}
async function init({ files, language, probe }: Extract<LocalRequest, { files: unknown }>) {
  const wasm = await packaged(wasmUrl)
  const vad = await packaged(vadUrl)
  self.fetch = async () => {
    throw new Error()
  }
  env.logLevel = LogLevel.NONE
  env.allowRemoteModels = false
  env.allowLocalModels = true
  env.useBrowserCache = false
  env.useWasmCache = false
  env.useFSCache = false
  env.localModelPath = '/models/'
  env.fetch = async (path) => {
    const key = String(path)
    if (!key.startsWith('/models/tiny/')) throw new Error()
    const name = key.slice('/models/tiny/'.length)
    if (!Object.hasOwn(files, name)) throw new Error()
    return new Response(files[name])
  }
  ort.env.wasm.numThreads = 1
  ort.env.wasm.wasmPaths = {}
  ort.env.wasm.wasmBinary = new Uint8Array(wasm)
  const detector = new LocalAudio(await Silero.new(ort, async () => vad))
  const transcribe = await pipeline('automatic-speech-recognition', 'tiny', { dtype: 'q8', device: 'wasm' })
  env.fetch = async () => {
    throw new Error()
  }
  if (probe) {
    await detector.accept({ speaker: 'unknown', at: 32, samples: new Int16Array(512) }, false)
    await transcribe(new Float32Array(16000), { language, task: 'transcribe', max_new_tokens: 8 })
  }
  return async ({ frames, behind, finish }: Extract<LocalRequest, { frames: unknown }>) => {
    const finals: SttText[] = []
    for (const frame of finish ? [null] : frames) {
      for (const { audio, ...meta } of await detector.accept(frame, behind)) {
        const output = await transcribe(audio, {
          language,
          task: 'transcribe',
          max_new_tokens: Math.min(96, 24 + Math.ceil(audio.length / 1000)),
        })
        const text = output.text.trim()
        if (text) finals.push({ ...meta, text, language })
      }
    }
    return finals
  }
}
let run: Awaited<ReturnType<typeof init>> | undefined
self.onmessage = async ({ data }: MessageEvent<LocalRequest>) => {
  try {
    if ('files' in data) {
      run = await init(data)
      self.postMessage([])
    } else if (run) self.postMessage(await run(data))
    else throw new Error()
  } catch {
    self.postMessage(null)
  }
}
