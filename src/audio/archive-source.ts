import { blockSamples, samplesPerHour } from '../archive-protocol'
import type { AppDB } from '../db'
import { abortable } from '../llm/client'

export type LocalRecording = { sessionId: string; startedAt: number; interval: string; consentAt: number }
export function committedAudio(
  db: AppDB,
  source: LocalRecording,
  signal: AbortSignal,
  binding?: { group: string; origin: string },
) {
  const { sessionId, startedAt, interval, consentAt } = source
  return async (seq: number, seal = false, metadataOnly = false) => {
    signal.throwIfAborted()
    const limit = AbortSignal.any([signal, AbortSignal.timeout(3000)])
    if (!Number.isSafeInteger(seq) || seq < 0 || seq > samplesPerHour / blockSamples) throw Error()
    return abortable(
      db.transaction(
        'r',
        [db.sessions, db.audioInfo, db.audioChunks, db.deletion, db.recordingLinks, db.recordingRemovals],
        async () => {
          const session = await db.sessions.get(sessionId)
          if (session?.startedAt !== startedAt || (await db.deletion.count())) throw Error()
          if (binding) {
            const link = await db.recordingLinks.get(binding.group)
            if (
              !link ||
              link.sessionId !== sessionId ||
              link.startedAt !== startedAt ||
              link.origin !== binding.origin ||
              (await db.recordingRemovals.get(binding.group))
            )
              throw Error()
          }
          const info = await db.audioInfo.get(sessionId)
          const row = info?.intervals.find((r) => r.interval === interval)
          if (
            !row ||
            row.sessionId !== sessionId ||
            row.consentAt !== consentAt ||
            !Number.isSafeInteger(row.first) ||
            row.first < 0 ||
            !Number.isSafeInteger(row.samples) ||
            row.samples <= 0 ||
            row.samples > samplesPerHour ||
            row.count !== Math.ceil(row.samples / blockSamples) ||
            row.first + row.count > samplesPerHour / blockSamples + 119
          )
            throw Error()
          if (seal) {
            if (!row.complete || seq !== row.count) throw Error()
            return { total: row.samples }
          }
          if (seq >= row.count) throw Error()
          if (metadataOnly) return {}
          const pos = row.first + seq
          const b = await db.audioChunks.get([sessionId, pos])
          if (
            !b ||
            b.interval !== interval ||
            b.sessionId !== sessionId ||
            b.seq !== pos ||
            !(b.pcm instanceof Int16Array) ||
            b.pcm.length !== Math.min(blockSamples, row.samples - seq * blockSamples) ||
            !Number.isFinite(b.at)
          )
            throw Error()
          return { block: { pcm: b.pcm, at: b.at } }
        },
      ),
      limit,
    )
  }
}
