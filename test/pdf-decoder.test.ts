import { strToU8, zlibSync } from 'fflate'
import { expect, it, vi } from 'vitest'
import { pagesText } from '../src/pdf-import'

function sample(spaces: number) {
  const content = zlibSync(strToU8(' '.repeat(spaces) + 'BT /F1 12 Tf (Sample) Tj ET'))
  const before = strToU8(`%PDF-1.5
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 120 120] /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> /Contents 4 0 R >> endobj
4 0 obj << /Length ${content.length} /Filter /FlateDecode >>
stream
`)
  const after = strToU8('\nendstream\nendobj\ntrailer << /Root 1 0 R /Size 5 >>\n%%EOF')
  const bytes = new Uint8Array(before.length + content.length + after.length)
  bytes.set(before)
  bytes.set(content, before.length)
  bytes.set(after, before.length + content.length)
  return bytes
}

it('§83 runs the packaged PDF.js decoder on older runtimes and stops oversized compressed page streams', async () => {
  const post = vi.fn()
  vi.stubGlobal('postMessage', post)
  const hex = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'toHex')
  Reflect.deleteProperty(Uint8Array.prototype, 'toHex')
  try {
    await import('../src/pdf-worker')
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
    async function read(count: number) {
      const task = getDocument({
        data: sample(count),
        stopAtErrors: true,
        verbosity: 0,
        disableFontFace: true,
        useSystemFonts: false,
        useWasm: false,
      })
      try {
        return await pagesText(await task.promise, new AbortController().signal)
      } finally {
        await task.destroy()
      }
    }
    expect(await read(128)).toContain('Sample')
    expect(post).not.toHaveBeenCalled()
    await expect(read(9 * 1024 * 1024)).rejects.toThrow()
    expect(post).toHaveBeenCalledWith('pdf-decode-limit')
  } finally {
    if (hex) Object.defineProperty(Uint8Array.prototype, 'toHex', hex)
    vi.unstubAllGlobals()
  }
})
