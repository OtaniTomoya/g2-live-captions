import { excelText } from './excel-import'

self.onmessage = async ({ data }: MessageEvent<Blob>) => {
  try {
    self.postMessage(await excelText(data))
  } catch {
    self.postMessage(null)
  }
}
