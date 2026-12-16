import { readerPages } from './glasses/reader-text'
import { DISPLAY_URL, ZERO_WIDTH_DROP } from './glasses/text'
import { indexScript } from './voice-script'

// Scripts can contain Unicode paths and query values. Use reader delimiters even for bare links.
const bareLink = /\b((?:[a-z0-9-]{1,63}\.)+[a-z]{2,63})\b(?::\d{1,5})?[/?#][^\s。、！？「」『』【】（）〈〉《》]*/gi
self.onmessage = ({ data }: MessageEvent<string | { voice: string }>) => {
  try {
    const plain = (typeof data === 'string' ? data : data.voice)
      .normalize('NFC')
      .replace(ZERO_WIDTH_DROP, '')
      .replace(DISPLAY_URL, '')
      .replace(bareLink, (link, host: string) => (/\.js$/i.test(host) || link === host + '?' ? link : ''))
    self.postMessage(typeof data === 'string' ? readerPages(plain) : indexScript(plain))
  } catch {
    self.postMessage('failure')
  }
}
