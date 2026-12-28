import { afterEach, expect, it, vi } from 'vitest'

const mock = vi.hoisted(() => ({
  env: {} as Record<string, unknown> & { fetch?: (s: string) => Promise<Response> },
  wasm: {} as Record<string, unknown>,
  run: vi.fn(async () => ({ text: '無音時に生成された架空の文' })),
  vad: vi.fn(async () => ({ isSpeech: 0, notSpeech: 1 })),
}))
vi.mock('@huggingface/transformers', () => ({
  env: mock.env,
  LogLevel: { NONE: 50 },
  pipeline: async () => {
    expect(await (await mock.env.fetch?.('/models/tiny/config.json'))?.text()).toBe('ok')
    await expect(mock.env.fetch?.('https://example.invalid/model')).rejects.toThrow()
    await expect(fetch('https://example.invalid')).rejects.toThrow()
    return mock.run
  },
}))
vi.mock('onnxruntime-web/wasm', () => ({ env: { wasm: mock.wasm } }))
vi.mock('@ricky0123/vad-web/dist/models/silero', () => ({
  Silero: { new: async () => ({ process: mock.vad, reset_state: vi.fn() }) },
}))
afterEach(() => vi.unstubAllGlobals())
it('loads only the packaged CPU and VAD assets, runs silence and never surfaces probe text', async () => {
  const get = vi.fn(async () => new Response('asset'))
  const postMessage = vi.fn()
  const worker = { location: { origin: new URL(import.meta.url).origin }, postMessage, onmessage: vi.fn() }
  vi.stubGlobal('self', globalThis)
  vi.stubGlobal('location', worker.location)
  vi.stubGlobal('postMessage', postMessage)
  vi.stubGlobal('onmessage', worker.onmessage)
  vi.stubGlobal('fetch', get)
  await import('../src/stt/local-worker')
  await globalThis.onmessage?.call(
    globalThis as Window & typeof globalThis,
    new MessageEvent('message', {
      data: { files: { 'config.json': new TextEncoder().encode('ok').buffer }, language: 'ja', probe: true },
    }),
  )
  expect(postMessage).toHaveBeenCalledWith([])
  expect(mock.vad).toHaveBeenCalledTimes(1)
  expect(mock.run).toHaveBeenCalledTimes(1)
  expect(mock.env).toMatchObject({ allowRemoteModels: false, useBrowserCache: false, useWasmCache: false })
  expect(mock.wasm).toMatchObject({ numThreads: 1, wasmPaths: {}, wasmBinary: expect.any(Uint8Array) })
  expect(get).toHaveBeenCalledTimes(2)
  expect(get).toHaveBeenCalledWith(
    expect.objectContaining({ pathname: expect.stringContaining('ort-wasm-simd-threaded.wasm') }),
    { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' },
  )
  expect(get).toHaveBeenCalledWith(
    expect.objectContaining({ pathname: expect.stringContaining('silero_vad_v6.onnx') }),
    expect.anything(),
  )
})

it('passes the selected source language and returns the last phrase only on explicit finish', async () => {
  vi.resetModules()
  mock.vad.mockResolvedValue({ isSpeech: 1, notSpeech: 0 })
  mock.run.mockResolvedValue({ text: 'Hello' })
  const postMessage = vi.fn()
  vi.stubGlobal('self', globalThis)
  vi.stubGlobal('location', { origin: new URL(import.meta.url).origin })
  vi.stubGlobal('postMessage', postMessage)
  vi.stubGlobal('onmessage', vi.fn())
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('asset')),
  )
  await import('../src/stt/local-worker')
  const deliver = (data: unknown) =>
    globalThis.onmessage?.call(globalThis as Window & typeof globalThis, new MessageEvent('message', { data }))
  await deliver({ files: { 'config.json': new TextEncoder().encode('ok').buffer }, language: 'en', probe: false })
  await deliver({ frames: [{ speaker: 'other', at: 300, samples: new Int16Array(4800) }], behind: false })
  expect(postMessage).toHaveBeenLastCalledWith([])
  await deliver({ frames: [], behind: false, finish: true })
  expect(postMessage).toHaveBeenLastCalledWith([
    { text: 'Hello', language: 'en', speaker: 'other', startMs: 0, voiceStartMs: 0, endMs: 300 },
  ])
  expect(mock.run).toHaveBeenLastCalledWith(
    expect.any(Float32Array),
    expect.objectContaining({ language: 'en', task: 'transcribe' }),
  )
})
