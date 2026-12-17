import { readerPages } from './glasses/reader-text'
import { presentationText } from './glasses/text'
import { indexScript } from './voice-script'

self.onmessage = ({ data }: MessageEvent<string | { voice: string }>) => {
  try {
    const plain = presentationText(typeof data === 'string' ? data : data.voice)
    self.postMessage(typeof data === 'string' ? readerPages(plain) : indexScript(plain))
  } catch {
    self.postMessage('failure')
  }
}
