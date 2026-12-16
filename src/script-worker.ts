import { readerPages } from './glasses/reader-text'
import { withoutWebLinks } from './glasses/text'

self.onmessage = ({ data }: MessageEvent<string>) => self.postMessage(readerPages(withoutWebLinks(data, [])))
