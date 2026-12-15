import { type Format, type Report, renderPdf, renderWord } from './documents'

self.onmessage = async ({ data }: MessageEvent<{ format: Format; report: Report }>) => {
  try {
    const blob = await (data.format === 'pdf' ? renderPdf : renderWord)(data.report)
    self.postMessage(blob)
  } catch {
    self.postMessage(null)
  }
}
