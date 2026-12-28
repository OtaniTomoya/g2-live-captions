import { archiveRow, recoverySecret, samplesPerHour } from '../archive-protocol'
import type { AppDB } from '../db'
import { abortable } from '../llm/client'
import { archiveOrigin } from '../providers'
import { removeAudio } from './archive'
import { ArchiveFailure, type ArchiveService, audioService, type RemoteInterval } from './archive-client'

export type RecoveryInfo = { origin: string; remote: string; created: number; ready: boolean }
export class RestoreFailure extends Error {
  constructor(readonly reason: 'duplicate' | 'capacity' | 'storage' | 'cleanup') {
    super(reason)
  }
}

export async function restoreInterval(
  db: AppDB,
  service: ArchiveService,
  record: RemoteInterval,
  secret: string,
  signal: AbortSignal,
  active: () => boolean,
) {
  const { origin, apiKey } = service
  const result = archiveRow.safeParse(record)
  if (!result.success || !result.data.blocks || !Number.isFinite(new Date(result.data.created).getTime()))
    throw new ArchiveFailure('invalid')
  const row = result.data
  if (!recoverySecret.safeParse(secret).success || secret.slice(5) === apiKey.slice(5))
    throw new ArchiveFailure('decrypt')
  const api = audioService({ origin, apiKey }, signal, active)
  const sessionId = 'restored-' + crypto.randomUUID()
  const interval = crypto.randomUUID()
  const check = () => {
    if (signal.aborted || !active() || archiveOrigin() !== origin) throw new ArchiveFailure('cancelled')
  }
  const recovery = { origin, remote: row.interval, created: row.created, ready: false }
  async function reservation() {
    const info = await db.audioInfo.get(sessionId)
    if (
      !info ||
      !info.recovery ||
      info.recovery.ready ||
      info.recovery.remote !== row.interval ||
      info.recovery.origin !== origin ||
      info.samples !== row.samples ||
      (await db.deletion.count())
    )
      throw new ArchiveFailure('cancelled')
    check()
    return info
  }
  let reserved = false
  try {
    check()
    await db.transaction('rw', [db.sessions, db.audioInfo, db.deletion], async () => {
      if ((await db.deletion.count()) || (await db.sessions.get(sessionId))) throw new ArchiveFailure('cancelled')
      let samples = row.samples
      for (const info of await db.audioInfo.toArray()) {
        if (info.recovery?.origin === origin && info.recovery.remote === row.interval)
          throw new RestoreFailure('duplicate')
        samples += info.samples
      }
      if (samples > samplesPerHour * 2) throw new RestoreFailure('capacity')
      check()
      await db.audioInfo.add({ sessionId, samples: row.samples, intervals: [], recovery })
    })
    reserved = true
    check()
    const read = await api.reader(row, secret)
    let total = 0
    for (let seq = 0; seq < row.blocks; seq++) {
      // Leave headroom for the seal and other requests under the Worker's 120/minute limit.
      if (seq > 0) await abortable(new Promise<void>((resolve) => setTimeout(resolve, 600)), signal)
      await db.transaction('r', [db.audioInfo, db.deletion], reservation)
      const block = await read(seq)
      total += block.pcm.length
      await db.transaction('rw', [db.audioChunks, db.audioInfo, db.deletion], async (tx) => {
        check()
        const abort = () => tx.abort()
        signal.addEventListener('abort', abort, { once: true })
        try {
          const info = await reservation()
          await db.audioChunks.add({ ...block, sessionId, interval, seq })
          if (seq + 1 === row.blocks) {
            if (total !== row.samples) throw new ArchiveFailure('invalid')
            info.recovery = { ...recovery, ready: true }
            info.intervals = [
              {
                sessionId,
                interval,
                consentAt: null,
                first: 0,
                count: row.blocks,
                samples: total,
                complete: !!row.complete,
              },
            ]
            await db.audioInfo.put(info)
          }
          check()
        } finally {
          signal.removeEventListener('abort', abort)
        }
      })
    }
    check()
    return sessionId
  } catch (error) {
    if (reserved) {
      try {
        await removeAudio(db, sessionId)
      } catch {
        throw new RestoreFailure('cleanup')
      }
    }
    if (signal.aborted) throw new ArchiveFailure('cancelled')
    if (error instanceof ArchiveFailure || error instanceof RestoreFailure) throw error
    throw new RestoreFailure('storage')
  }
}
