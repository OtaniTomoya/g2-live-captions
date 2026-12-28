import type { AppDB } from '../db'
import { abortable } from '../llm/client'
import { ArchiveBuffer, type AudioBlock } from './archive-buffer'
import type { PlaybackRange } from './archive-pages'
import { unlinkRecording } from './archive-unlink'
import { type ArchiveGrant, uploadRecording } from './archive-upload'

export type RecordingInterval = PlaybackRange & { consentAt: number | null; samples: number; complete: boolean }
export type RecordingInfo = {
  recovery?: import('./archive-restore').RecoveryInfo
  sessionId: string
  samples: number
  intervals: RecordingInterval[]
}
export const hourSamples = 16000 * 3600

export async function removeAudio(db: AppDB, id: string) {
  await db.transaction(
    'rw',
    [db.sessions, db.audioChunks, db.audioInfo, db.recordingLinks, db.recordingRemovals],
    async () => {
      if ((await db.sessions.get(id))?.endedAt === null) throw Error()
      await db.audioChunks.where('sessionId').equals(id).delete()
      await db.audioInfo.delete(id)
      await unlinkRecording(db, id)
    },
  )
}

export async function storeAudio(
  db: AppDB,
  sessionId: string,
  startedAt: number,
  interval: string,
  consentAt: number,
  signal: AbortSignal,
  block?: AudioBlock,
) {
  signal.throwIfAborted()
  await db.transaction('rw', [db.sessions, db.audioChunks, db.audioInfo, db.deletion], async (tx) => {
    signal.throwIfAborted()
    const abort = () => tx.abort()
    signal.addEventListener('abort', abort, { once: true })
    try {
      const session = await db.sessions.get(sessionId)
      if (session?.endedAt !== null || session.startedAt !== startedAt || (await db.deletion.count())) throw Error()
      const info: RecordingInfo = (await db.audioInfo.get(sessionId)) ?? { sessionId, samples: 0, intervals: [] }
      let row = info.intervals.at(-1)
      if (block) {
        const n = block.pcm.length
        if (!n || n > 32000 || info.samples + n > hourSamples) throw Error()
        let total = n
        await db.audioInfo.orderBy('samples').eachKey((k) => {
          total += Number(k)
        })
        if (total > hourSamples * 2) throw Error()
        if (row?.interval !== interval) {
          if (info.intervals.length >= 120 || info.intervals.some((r) => r.interval === interval)) throw Error()
          row = {
            sessionId,
            interval,
            consentAt,
            first: row ? row.first + row.count : 0,
            count: 0,
            samples: 0,
            complete: false,
          }
          info.intervals.push(row)
        }
        if (row.complete) throw Error()
        await db.audioChunks.add({ ...block, sessionId, interval, seq: row.first + row.count })
        row.count++
        row.samples += n
        info.samples += n
      } else {
        if (row?.interval !== interval) return
        row.complete = true
      }
      signal.throwIfAborted()
      await db.audioInfo.put(info)
    } finally {
      signal.removeEventListener('abort', abort)
    }
  })
}

export function recordAudio(
  db: AppDB,
  sessionId: string,
  startedAt: number,
  consentAt: number,
  fault: () => void,
  grant?: ArchiveGrant,
) {
  const transfer = grant ? uploadRecording(db, { sessionId, startedAt, consentAt }, grant) : undefined
  const interval = transfer?.localInterval ?? crypto.randomUUID()
  const write = (signal: AbortSignal, block?: AudioBlock) =>
    storeAudio(db, sessionId, startedAt, interval, consentAt, signal, block)
  const failed = () => {
    transfer?.cancel()
    fault()
  }
  const buffer = new ArchiveBuffer(async (b, s) => {
    await write(s, b)
    if (!s.aborted) transfer?.committed()
  }, failed)
  return {
    push: buffer.push.bind(buffer),
    uploaded: transfer?.done,
    cancelUpload: transfer?.cancel,
    async stop() {
      transfer?.beginDrain()
      if (!(await buffer.stop())) return false
      const signal = AbortSignal.timeout(3000)
      try {
        await abortable(write(signal), signal)
        void transfer?.finish()
        return true
      } catch {
        failed()
        return false
      }
    },
  }
}
