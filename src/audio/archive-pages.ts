import type { Table } from 'dexie'
export type StoredBlock = { sessionId: string; seq: number; interval: string; at: number; pcm: Int16Array }
export type PlaybackRange = { sessionId: string; first: number; count: number; interval: string }
export async function readPage(table: Table<StoredBlock, [string, number]>, range: PlaybackRange, offset: number) {
  const { first, count, sessionId, interval } = range
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= count || offset % 30 !== 0) throw Error()
  const start = first + offset
  const n = Math.min(30, count - offset)
  const rows = await table
    .where('[sessionId+seq]')
    .between([sessionId, start], [sessionId, start + n])
    .limit(n)
    .toArray()
  if (rows.length !== n) throw Error()
  let length = 0
  for (const [i, b] of rows.entries()) {
    if (
      b.interval !== interval ||
      b.seq !== start + i ||
      b.sessionId !== sessionId ||
      !(b.pcm instanceof Int16Array) ||
      b.pcm.length < 1 ||
      b.pcm.length > 32000
    )
      throw Error()
    length += b.pcm.length
  }
  const data = new Int16Array(length)
  let pos = 0
  for (const b of rows) {
    data.set(b.pcm, pos)
    pos += b.pcm.length
  }
  return data
}
