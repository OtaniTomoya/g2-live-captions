import { getDocument, PDFWorker } from 'pdfjs-dist'
import portUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?worker&url'
import { abortable } from './llm/client'
import { pagesText } from './pdf-import'

const cmaps = import.meta.glob<string>('/node_modules/pdfjs-dist/cmaps/*.bcmap', {
  eager: true,
  query: '?url&inline',
  import: 'default',
})
const maps = new Map(Object.entries(cmaps).map(([path, url]) => [path.split('/').pop(), url]))

export async function readPdf(data: ArrayBuffer, signal: AbortSignal) {
  const failure = new AbortController()
  const active = AbortSignal.any([signal, failure.signal])
  class LocalData {
    async fetch({ kind, filename }: { kind: string; filename: string }) {
      if (kind !== 'cMapUrl') throw new Error()
      const encoded = maps.get(filename)?.split(',')[1]
      if (!encoded) {
        failure.abort()
        throw new Error()
      }
      return Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))
    }
  }
  const port = new Worker(portUrl, { type: 'module' })
  port.onerror = (e) => {
    e.preventDefault()
    failure.abort()
  }
  port.onmessageerror = () => failure.abort()
  try {
    const worker = PDFWorker.create({ port, verbosity: 0 })
    try {
      const task = getDocument({
        worker,
        data,
        BinaryDataFactory: LocalData,
        cMapPacked: true,
        disableFontFace: true,
        disableWorkerRendering: true,
        useWorkerFetch: false,
        useSystemFonts: false,
        useWasm: false,
        stopAtErrors: true,
        verbosity: 0,
      })
      try {
        const doc = await abortable(task.promise, active)
        return await abortable(pagesText(doc, active), active)
      } finally {
        // A stuck parser may never acknowledge destruction. Always stop its dedicated port.
        void task.destroy().catch(() => {})
      }
    } finally {
      worker.destroy()
    }
  } finally {
    port.terminate()
  }
}
