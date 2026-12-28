import { afterEach, expect, it, vi } from 'vitest'

const { run, release } = vi.hoisted(() => ({ run: vi.fn(), release: vi.fn() }))
vi.mock('../src/stt/speech-detector', () => ({ packaged: async () => new ArrayBuffer(1) }))
vi.mock('onnxruntime-web/wasm', () => ({
  env: { wasm: {} },
  Tensor: class {},
  InferenceSession: { create: async () => ({ run, release }) },
}))
afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllGlobals()
  vi.resetModules()
})
it.each(['ok', 'constant', 'nan', 'shape', 'oom'])(
  'checks synthetic reference outputs and releases the session on %s',
  async (why) => {
    const postMessage = vi.fn()
    const scope = { postMessage, onmessage: (_e: { data: ArrayBuffer }) => {} }
    vi.stubGlobal('self', scope)
    await import('../src/stt/voice-worker')
    const a = new Float32Array(256)
    a[0] = 1.045
    const b = new Float32Array(256)
    b[0] = why === 'nan' ? Number.NaN : 0.683
    b[1] = 0.639
    run.mockResolvedValueOnce({ embs: { data: a, dims: [1, 256] } })
    if (why === 'oom') run.mockRejectedValueOnce(new Error())
    else
      run.mockResolvedValueOnce({
        embs: { data: why === 'constant' ? a : b, dims: why === 'shape' ? [256] : [1, 256] },
      })
    scope.onmessage({ data: new ArrayBuffer(1) })
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledExactlyOnceWith(why === 'ok'))
    expect(release).toHaveBeenCalledTimes(1)
  },
)
