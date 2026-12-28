import { archiveId } from '../archive-protocol'
import type { AppDB } from '../db'
import { archiveOrigin } from '../providers'
import { type ArchiveService, audioService } from './archive-client'

export type Removal = { origin: string; group: string }
export type RecordingLink = Removal & { sessionId: string; startedAt: number }

export async function recordingGroup(
  db: AppDB,
  sessionId: string,
  startedAt: number,
  origin: string,
  active: () => boolean,
) {
  return db.transaction('rw', [db.sessions, db.deletion, db.recordingLinks, db.recordingRemovals], async (tx) => {
    const session = await db.sessions.get(sessionId)
    if (
      !active() ||
      !origin ||
      archiveOrigin() !== origin ||
      session?.startedAt !== startedAt ||
      session.endedAt !== null ||
      (await db.deletion.count())
    )
      throw Error()
    const existing = await db.recordingLinks.where('[sessionId+origin]').equals([sessionId, origin]).first()
    if (existing) {
      if (
        existing.startedAt !== startedAt ||
        existing.group !== archiveId.parse(existing.group) ||
        (await db.recordingRemovals.get(existing.group)) ||
        !active()
      )
        throw Error()
      return existing.group
    }
    const group = crypto.randomUUID()
    if (await db.recordingRemovals.get(group)) throw Error()
    await db.recordingLinks.add({ sessionId, startedAt, origin, group })
    if (!active()) {
      tx.abort()
      throw Error()
    }
    return group
  })
}

export async function removePendingRecording(
  db: AppDB,
  service: ArchiveService,
  group: string,
  signal: AbortSignal,
  active: () => boolean,
  displayedRevision?: string,
) {
  const { origin } = service
  const api = audioService(service, signal, active)
  async function pending() {
    return db.transaction('r', [db.deletion, db.recordingRemovals, db.recordingLinks], async () => {
      const row = await db.recordingRemovals.get(group)
      if (
        !row ||
        row.origin !== origin ||
        group !== archiveId.parse(group) ||
        (await db.recordingLinks.get(group)) ||
        (await db.deletion.count())
      )
        throw Error()
    })
  }
  await pending()
  const revision = displayedRevision ?? (await api.list()).revision
  await pending()
  await api.remove(revision, group)
  await db.transaction('rw', db.recordingRemovals, async () => {
    if ((await db.recordingRemovals.get(group))?.origin === origin) await db.recordingRemovals.delete(group)
  })
}
