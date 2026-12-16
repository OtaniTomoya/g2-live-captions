import type { AppDB } from './db'
import type { LocalFile } from './files'
import type { Passage } from './library-rank'
import { abortable } from './llm/client'

type Matches = { passages: Passage[]; omitted: boolean }
export function initialSelection(passages: Passage[]) {
  const included = new Set<Passage>()
  let budget = 4320
  for (const item of passages) {
    if (included.size === 12) break
    if (item.text.length > budget) continue
    included.add(item)
    budget -= item.text.length
  }
  return included
}
export async function findPassages(
  db: AppDB,
  scope: LocalFile[],
  question: string,
  lifetime: AbortSignal,
  progress: (n: number) => void,
  sensitive: (value: string) => boolean,
) {
  if (!scope.length || !question.trim()) throw Error('empty')
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(90000)])
  signal.throwIfAborted()
  const worker = new Worker(new URL('./library-worker.ts', import.meta.url), { type: 'module' })
  try {
    let failed = false,
      skipped = false
    let rejectWorker: ((error: Error) => void) | undefined
    worker.onerror = worker.onmessageerror = () => {
      failed = true
      rejectWorker?.(Error('worker'))
    }
    for (let start = 0; start < scope.length; ) {
      let bytes = 0,
        end = start
      while (end < scope.length && end - start < 32 && bytes + scope[end]!.bytes <= 2 * 1024 * 1024)
        bytes += scope[end++]!.bytes
      if (start === end) throw Error('size')
      const batch = scope.slice(start, end)
      const rows = await abortable(db.fileBodies.bulkGet(batch.map((f) => f.id)), signal)
      signal.throwIfAborted()
      if (failed) throw Error('worker')
      const files = rows.flatMap((row, i) => {
        if (!row || !row.body || row.id !== batch[i]?.id) throw Error('missing')
        if (sensitive(batch[i]!.title) || sensitive(row.body)) {
          skipped = true
          return []
        }
        return { ordinal: start + i + 1, title: batch[i]!.title, body: row.body }
      })
      const last = end === scope.length
      const answer = await abortable(
        new Promise<Matches | 'more'>((resolve, reject) => {
          rejectWorker = reject
          worker.onmessage = ({ data }) => (data === 'failed' ? reject(Error('worker')) : resolve(data))
          worker.postMessage({ files, question, last })
        }),
        signal,
      )
      signal.throwIfAborted()
      progress(end)
      if (answer !== 'more' && last) {
        const passages = answer.passages.filter((p) => !sensitive(p.text))
        return { passages, omitted: answer.omitted, skipped: skipped || passages.length !== answer.passages.length }
      }
      if (answer !== 'more' || last) throw Error('protocol')
      start = end
    }
    throw Error('empty')
  } finally {
    worker.terminate()
  }
}
