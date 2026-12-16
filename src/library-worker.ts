import { libraryRank } from './library-rank'

type Batch = { question: string; files: { ordinal: number; title: string; body: string }[]; last: boolean }
let rank: ReturnType<typeof libraryRank> | undefined
self.onmessage = ({ data }: MessageEvent<Batch>) => {
  try {
    rank ??= libraryRank(data.question)
    for (const { ordinal, title, body } of data.files) rank.scan(ordinal, title, body)
    self.postMessage(data.last ? rank.result() : 'more')
  } catch {
    self.postMessage('failed')
  }
}
