import Dexie from 'dexie'
import type { AppDB, SegmentRow, Speaker } from './db'
import { matcher } from './history-terms'
import type { Segment } from './transcript/store'

export type LiveAnswer = {
  message: string
  spent: number
  pendingSpent?: Promise<number>
  valid?: () => Promise<boolean>
  web?: { mark: string; sources?: import('./cues/web-answer').Sources }
  memoryCount?: number
  incomplete?: boolean
  documents?: 'matched' | 'none' | 'unavailable'
  answer?: {
    text: string
    sources: (
      | { web: number; quote: string }
      | { memory: string; label: string; quote: string; at: number }
      | { quote: string; at: number; speaker: Speaker; label?: string | undefined }
      | { quote: string; title: string; position: number }
    )[]
  }[]
}
export type AskLive = (
  id: string,
  question: string,
  signal: AbortSignal,
  progress: (spent: number, total: number, stage?: string) => void,
) => Promise<LiveAnswer>

type Candidate = { row: SegmentRow; index: number; rank: number }
const priority = (a: Candidate, b: Candidate) => b.rank - a.rank || b.index - a.index

/** §56. The ring snapshot owns its entire time range, including rows still being written. */
export async function questionSpeech(
  db: AppDB,
  id: string,
  question: string,
  tail: readonly (Segment & { participantId?: string | undefined })[],
  readOlder: boolean,
  signal: AbortSignal,
  gaps: readonly { from: number; to: number }[] = [],
  missing = false,
) {
  const score = matcher(question)
  const first = tail[0]
  if (!first) throw new Error('missing speech')
  const older = (after: number) =>
    db.segments.where('[sessionId+at]').between([id, after], [id, first.at], false, false)
  signal.throwIfAborted()
  const count = readOlder ? await older(Dexie.minKey).count() : 0
  const partial = missing || count < first.id - 1
  async function visitOlder(visit: (row: SegmentRow) => void) {
    let after = Dexie.minKey
    let seen = 0
    while (seen < count) {
      signal.throwIfAborted()
      const batch = await older(after).limit(128).toArray()
      const last = batch.at(-1)
      if (!last || last.at <= after) throw new Error('speech changed')
      for (const row of batch) visit(row)
      seen += batch.length
      after = last.at
    }
    if (seen !== count) throw new Error('speech changed')
  }
  // Count only eligible turns for sampling. Keep raw positions for gap markers.
  let eligible = tail.reduce((n, row) => (row.source === 'tab' ? n : n + 1), 0)
  await visitOlder((row) => {
    if (row.source !== 'tab') eligible++
  })
  signal.throwIfAborted()
  let position = 0
  const total = count + tail.length
  // Prioritize the midpoint, then quarters, eighths, etc. Long turns may leave
  // room for only a few samples, even when there are fewer than 200 turns.
  const samples = new Map<number, number>()
  for (let parts = 2; parts <= 256; parts *= 2) {
    for (let n = 1; n < parts; n += 2) {
      const i = Math.floor((eligible * n) / parts)
      if (!samples.has(i)) samples.set(i, 0.001 / parts)
    }
  }
  let index = 0,
    previous: Candidate | undefined,
    previousScore = 0
  const best: Candidate[] = []
  const add = (row: SegmentRow) => {
    signal.throwIfAborted()
    if (row.source === 'tab') {
      index++
      previous = undefined
      previousScore = 0
      return
    }
    const hit = score(row.text, true)
    const prior = previous?.row
    let pair = 0
    if (
      prior &&
      !partial &&
      prior.participantId === row.participantId &&
      (prior.participantId || (prior.speaker !== 'unknown' && prior.speaker === row.speaker)) &&
      row.at >= prior.at &&
      row.at - prior.at <= 15000 &&
      (gaps.length < 100 || prior.at > (gaps[0]?.to ?? Infinity)) &&
      !gaps.some((g) => g.from <= row.at && g.to >= prior.at)
    ) {
      const joined = score(prior.text + '\n' + row.text, true)
      if (joined > Math.max(previousScore, hit)) pair = joined
    }
    if (previous) previous.rank = Math.max(previous.rank, pair, hit * 0.8)
    const edge = position === 0 || position === eligible - 1
    const rank = Math.max(edge ? 2 : 0, hit, pair, previousScore * 0.85, samples.get(position++) ?? 0)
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
  await visitOlder(add)
  for (const { at, text, speaker, participantId, source } of tail)
    add({ sessionId: id, at, text, speaker, participantId, ...(source && { source }) })
  if (position !== eligible) throw new Error('speech changed')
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
      if ((prev?.index ?? -1) + 1 !== index) breaks.add(n + 1)
      return { ...row, id: n + 1 }
    })
  return { rows, breaks, incomplete: rows.length < total || partial }
}
