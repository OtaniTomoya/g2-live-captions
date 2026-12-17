import type { PDFDocumentProxy } from 'pdfjs-dist'
import { expect, it, vi } from 'vitest'
import { fileLimit } from '../src/file-text'
import { pagesText, pdfText } from '../src/pdf-import'

const mock = vi.hoisted(() => ({ getDocument: vi.fn(), destroy: vi.fn() }))
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  getDocument: mock.getDocument,
  PDFWorker: { create: () => ({ destroy: mock.destroy }) },
}))
function fixture(pages: string[][]) {
  const cleanup = vi.fn()
  const cancel = vi.fn()
  const getPage = vi.fn(async (i: number) => ({
    cleanup,
    streamTextContent: () =>
      new ReadableStream({
        start(c) {
          for (const str of pages[i - 1] ?? []) c.enqueue({ items: [{ str, hasEOL: str === '行' }] })
          c.close()
        },
        cancel,
      }),
  }))
  return { doc: { numPages: pages.length, getPage } as unknown as PDFDocumentProxy, cleanup, cancel, getPage }
}
const signal = new AbortController().signal
it('§83 retains page numbers, breaks and empty pages up to page 300', async () => {
  const { doc, cleanup } = fixture([['行', '本文'], ...Array(298).fill([]), ['<script>']])
  const body = await pagesText(doc, signal)
  expect(body).toMatch(/^1ページ\n行\n本文\n\n2ページ\n（文字なし）/)
  expect(body).toMatch(/300ページ\n<script>$/)
  expect(cleanup).toHaveBeenCalledTimes(300)
})
it('rejects excessive pages, no usable text, controls and oversized files', async () => {
  const { doc, getPage } = fixture(Array(301).fill([]))
  await expect(pagesText(doc, signal)).rejects.toThrow()
  expect(getPage).not.toHaveBeenCalled()
  for (const text of ['', ' \u200b', 'foo\u202e'])
    await expect(pagesText(fixture([[text]]).doc, signal)).rejects.toThrow()
  await expect(pdfText(new Blob(), signal)).rejects.toThrow()
  await expect(pdfText(new Blob([new Uint8Array(16 * fileLimit + 1)]), signal)).rejects.toThrow()
})
it('counts UTF-8 including headers and cancels on overflow', async () => {
  const body = '文' + 'a'.repeat(fileLimit - new TextEncoder().encode('1ページ\n文').length)
  expect(await pagesText(fixture([[body]]).doc, signal)).toBe('1ページ\n' + body)
  const { doc, cancel, cleanup } = fixture([[body, 'x', 'tail']])
  await expect(pagesText(doc, signal)).rejects.toThrow()
  expect(cancel).toHaveBeenCalledOnce()
  expect(cleanup).toHaveBeenCalledOnce()
})
it.each(['timeout', 'failure', 'error', 'success', 'missing map', 'decode limit'])(
  'terminates PDF worker on %s even if destroy hangs',
  async (why) => {
    // Load the bundled CMaps before timing worker creation under concurrent test load.
    await import('../src/pdf-reader')
    const controller = new AbortController()
    const terminate = vi.fn()
    let port!: Worker
    vi.stubGlobal(
      'Worker',
      class {
        constructor() {
          port = this as unknown as Worker
        }
        terminate = terminate
      },
    )
    const pending = new Promise<never>(() => {})
    const destroy = vi.fn(() => pending)
    mock.destroy.mockClear()
    mock.getDocument.mockImplementationOnce(() => ({
      destroy,
      promise:
        why === 'failure'
          ? Promise.reject(new Error())
          : why === 'success'
            ? Promise.resolve(fixture([['本文']]).doc)
            : pending,
    }))
    try {
      const result = pdfText(new Blob(['test']), controller.signal)
      const checked =
        why === 'success' ? expect(result).resolves.toBe('1ページ\n本文') : expect(result).rejects.toThrow()
      await vi.waitFor(() => expect(port).toBeDefined())
      const config = mock.getDocument.mock.lastCall?.[0]
      expect(config).toMatchObject({
        useWorkerFetch: false,
        useWasm: false,
        disableFontFace: true,
        useSystemFonts: false,
      })
      if (why === 'decode limit') port.onmessage?.(new MessageEvent('message', { data: 'pdf-decode-limit' }))
      if (why === 'timeout') controller.abort(new DOMException('', 'TimeoutError'))
      if (why === 'error') port.onerror?.(new Event('error') as ErrorEvent)
      if (why === 'missing map')
        await expect(
          new config.BinaryDataFactory().fetch({ kind: 'cMapUrl', filename: 'unknown.bcmap' }),
        ).rejects.toThrow()
      await checked
      expect(destroy).toHaveBeenCalledOnce()
      expect(mock.destroy).toHaveBeenCalledOnce()
      expect(terminate).toHaveBeenCalledOnce()
    } finally {
      vi.unstubAllGlobals()
    }
  },
)
it('§104 keeps only authored labels in a script', async () => {
  const { doc } = fixture([['1ページ', '行'], [], ['終わり']])
  expect(await pagesText(doc, signal, false)).toBe('1ページ行\n\n\n\n\n終わり')
})
