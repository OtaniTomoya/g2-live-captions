import { wordText } from './word-import'

self.onmessage = async ({ data }: MessageEvent<Blob>) => {
  try {
    self.postMessage(await wordText(data))
  } catch {
    self.postMessage(null)
  }
}
