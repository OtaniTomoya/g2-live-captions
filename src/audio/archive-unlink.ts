import type { AppDB } from '../db'
// Called in the same transaction as the local deletion.
export async function unlinkRecording(db: AppDB, sessionId: string) {
  const links = db.recordingLinks.where('sessionId').equals(sessionId)
  for (const { origin, group } of await links.toArray()) {
    await db.recordingRemovals.add({ origin, group })
    await db.recordingLinks.delete(group)
  }
}
