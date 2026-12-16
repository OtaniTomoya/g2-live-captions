import type { PDFDocumentProxy } from 'pdfjs-dist'
import { fileLimit, hasVisibleText, textProblem } from './file-text'
import { abortable } from './llm/client'

export async function pdfText(file: Blob, signal: AbortSignal, labels = true) {
  signal.throwIfAborted()
  if (!file.size || file.size > 16 * fileLimit) throw new Error()
  const { readPdf } = await abortable(import('./pdf-reader'), signal)
  signal.throwIfAborted()
  const bytes = await abortable(file.arrayBuffer(), signal)
  signal.throwIfAborted()
  if (bytes.byteLength !== file.size) throw new Error()
  return readPdf(bytes, signal, labels)
}

export async function pagesText(doc: PDFDocumentProxy, signal: AbortSignal, labels = true) {
  if (!Number.isInteger(doc.numPages) || doc.numPages < 1 || doc.numPages > 300) throw new Error()
  let remaining = fileLimit
  const encoder = new TextEncoder()
  const parts: string[] = []
  function append(value: string) {
    if (value.length > remaining) throw new Error()
    remaining -= encoder.encode(value).length
    if (remaining < 0) throw new Error()
    parts.push(value)
  }
  let anyText = false
  for (let i = 1; i <= doc.numPages; i++) {
    signal.throwIfAborted()
    const page = await doc.getPage(i)
    const reader = page.streamTextContent().getReader()
    let complete = false
    try {
      append((i === 1 ? '' : '\n\n') + (labels ? i + 'ページ\n' : ''))
      let visible = false
      for (;;) {
        signal.throwIfAborted()
        const { done, value } = await reader.read()
        if (done) {
          complete = true
          break
        }
        for (const item of value.items) {
          if (typeof item.str !== 'string') throw new Error()
          if (item.str) {
            append(item.str)
            visible ||= hasVisibleText(item.str)
          }
          if (item.hasEOL) append('\n')
        }
      }
      if (labels && !visible) append('（文字なし）')
      anyText ||= visible
    } finally {
      if (!complete) void reader.cancel(new Error()).catch(() => {})
      page.cleanup()
    }
  }
  const text = parts.join('')
  if (!anyText || textProblem(text)) throw new Error()
  return text
}
