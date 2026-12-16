import Dexie from 'dexie'
import type { AppDB, SegmentRow, Speaker } from './db'
import { matcher } from './history-terms'
import type { Segment } from './transcript/store'

export type LiveAnswer = {
  message: string
  spent: number
  incomplete?: boolean
  answer?: { text: string; sources: { quote: string; at: number; speaker: Speaker }[] }[]
}
export type AskLive = (
  id: string,
  question: string,
  signal: AbortSignal,
  progress: (spent: number, total: number) => void,
) => Promise<LiveAnswer>

type Candidate = { row: SegmentRow; index: number; rank: number }
const priority = (a: Candidate, b: Candidate) => b.rank - a.rank || b.index - a.index

/** §56. The ring snapshot owns its entire time range, including rows still being written. */
export async function questionSpeech(
  db: AppDB,
  id: string,
  question: string,
  tail: readonly Segment[],
  readOlder: boolean,
  signal: AbortSignal,
) {
  const score = matcher(question)
  const first = tail[0]
  if (!first) throw new Error('missing speech')
  const older = (after: number) =>
    db.segments.where('[sessionId+at]').between([id, after], [id, first.at], false, false)
  signal.throwIfAborted()
  const count = readOlder ? await older(Dexie.minKey).count() : 0
  const total = count + tail.length
  const interval = Math.max(1, Math.ceil(total / 100))
  let index = 0,
    previous: Candidate | undefined,
    previousScore = 0
  const best: Candidate[] = []
  const add = (row: SegmentRow) => {
    signal.throwIfAborted()
    const hit = score(row.text, true)
    if (previous) previous.rank = Math.max(previous.rank, hit * 0.8)
    const edge = index === 0 || index === total - 1
    const rank = Math.max(edge ? 2 : 0, hit, previousScore * 0.85, index % interval === 0 ? 0.001 : 0)
    previous = { row, index: index++, rank }
    previousScore = hit
    best.push(previous)
    // Keep the last candidate until its following turn is known.
    if (best.length > 400) {
      best.pop()
      best.sort(priority).length = 200
      best.push(previous)
    }
  }
  let after = Dexie.minKey
  while (index < count) {
    signal.throwIfAborted()
    const batch = await older(after).limit(128).toArray()
    const last = batch.at(-1)
    if (!last || last.at <= after) throw new Error('speech changed')
    for (const row of batch) add(row)
    after = last.at
  }
  if (index !== count) throw new Error('speech changed')
  for (const { at, text, speaker } of tail) add({ sessionId: id, at, text, speaker })
  const selected: Candidate[] = []
  let capacity = 12000
  for (const candidate of best.sort(priority)) {
    if (candidate.row.text.length > capacity) continue
    selected.push(candidate)
    capacity -= candidate.row.text.length
    if (selected.length === 200 || !capacity) break
  }
  const breaks = new Set<number>()
  const rows = selected
    .sort((a, b) => a.index - b.index)
    .map(({ row, index }, n) => {
      const prev = selected[n - 1]
      if (prev && prev.index + 1 !== index) breaks.add(n + 1)
      return { ...row, id: n + 1 }
    })
  return { rows, breaks, incomplete: rows.length < total || count < first.id - 1 }
}
