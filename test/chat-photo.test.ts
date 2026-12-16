// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { preparePhoto, validPhoto } from '../src/chat-photo'

const signal = new AbortController().signal
function png(w: number, h: number, type = 'image/png') {
  const bytes = new Uint8Array(32)
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82])
  const view = new DataView(bytes.buffer)
  view.setUint32(16, w)
  view.setUint32(20, h)
  return new File([bytes], 'example.png', { type })
}
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
it.each([
  [8193, 1],
  [1, 8193],
  [6000, 4001],
  [0, 1],
  [1, 0],
  [4294967295, 1],
])('refuses %d by %d before decoding', async (w, h) => {
  const decode = vi.fn()
  vi.stubGlobal('createImageBitmap', decode)
  await expect(preparePhoto(png(w, h), signal)).rejects.toThrow()
  expect(decode).not.toHaveBeenCalled()
})
it('rejects type mismatch and skips reading files larger than 10 MiB', async () => {
  const decode = vi.fn()
  vi.stubGlobal('createImageBitmap', decode)
  await expect(preparePhoto(png(3, 4, 'image/jpeg'), signal)).rejects.toThrow()
  const file = png(3, 4)
  Object.defineProperty(file, 'size', { value: 10 * 1024 * 1024 + 1 })
  const read = vi.spyOn(file, 'arrayBuffer')
  await expect(preparePhoto(file, signal)).rejects.toThrow()
  expect(read).not.toHaveBeenCalled()
  expect(decode).not.toHaveBeenCalled()
})
it.each([
  [6000, 4000, 1067, 1600],
  [1, 8192, 1600, 1],
  [140, 70, 70, 140],
])('uses oriented dimensions, white background and no enlargement for %d by %d', async (w, h, dw, dh) => {
  const bitmap = { width: h, height: w, close: vi.fn() }
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async () => bitmap),
  )
  const ctx = { drawImage: vi.fn(), fillRect: vi.fn(), fillStyle: '' }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D)
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb) =>
    cb(new Blob([new Uint8Array([255, 216, 255, 217])], { type: 'image/jpeg' })),
  )
  expect(await preparePhoto(png(w, h), signal)).toBe('data:image/jpeg;base64,/9j/2Q==')
  expect(ctx.fillStyle).toBe('white')
  expect(ctx.fillRect).toHaveBeenCalledWith(0, 0, dw, dh)
  expect(ctx.drawImage).toHaveBeenCalledWith(bitmap, 0, 0, dw, dh)
  expect(bitmap.close).toHaveBeenCalledOnce()
})
it('closes mismatched decoded images and rejects excessive encoded bytes', async () => {
  const bitmap = { width: 10, height: 1, close: vi.fn() }
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async () => bitmap),
  )
  await expect(preparePhoto(png(1, 1), signal)).rejects.toThrow()
  expect(bitmap.close).toHaveBeenCalledOnce()
  expect(validPhoto('data:image/jpeg;base64,/9j/' + 'A'.repeat(3000000) + '/9k=')).toBe(false)
})
