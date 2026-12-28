import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})
async function processor(rate: number) {
  const postMessage = vi.fn()
  const port = { postMessage, onmessage: () => {} }
  vi.stubGlobal(
    'AudioWorkletProcessor',
    class {
      port = port
    },
  )
  vi.stubGlobal('sampleRate', rate)
  const register = vi.fn()
  vi.stubGlobal('registerProcessor', register)
  await import('../browser-extension/tab-pcm')
  expect(register).toHaveBeenCalledWith('tab-pcm', expect.any(Function))
  const C = register.mock.calls[0]![1]
  const instance = new C()
  return { port, process: (samples: Float32Array) => instance.process([[samples]]) }
}
it('requires the native 16 kHz context', async () => {
  await expect(processor(48000)).rejects.toThrow()
})
it('saturates and frames little endian samples across render quanta, keeping a single message outstanding', async () => {
  const { port, process } = await processor(16000)
  process(new Float32Array([-1.5, 1.5, 0.25, -0.5]))
  expect(port.postMessage).not.toHaveBeenCalled()
  process(new Float32Array(636 + 2 * 640))
  expect(port.postMessage).toHaveBeenCalledOnce()
  const [{ pcm, offset }, transfer] = port.postMessage.mock.calls[0]!
  expect(offset).toBe(0)
  expect(pcm.byteLength).toBe(1280)
  expect(transfer[0]).toBe(pcm)
  expect([...new Uint8Array(pcm, 0, 8)]).toEqual([0, 128, 255, 127, 0, 32, 0, 192])
  port.onmessage()
  for (let i = 0; i < 5; i++) process(new Float32Array(128))
  expect(port.postMessage).toHaveBeenCalledTimes(2)
  expect(port.postMessage.mock.calls[1]![0].offset).toBe(1920)
})
