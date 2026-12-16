import { readerPages } from './glasses/reader-text'
import { readerBody } from './glasses/text'

// Scripts can contain Unicode paths and query values. Use reader delimiters even for bare links.
const bareLink = /\b((?:[a-z0-9-]{1,63}\.)+[a-z]{2,63})\b(?::\d{1,5})?[/?#][^\s。、！？「」『』【】（）〈〉《》]*/gi
self.onmessage = ({ data }: MessageEvent<string>) =>
  self.postMessage(
    readerPages(
      readerBody(data).replace(bareLink, (link, host: string) =>
        /\.js$/i.test(host) || link === host + '?' ? link : '',
      ),
    ),
  )
