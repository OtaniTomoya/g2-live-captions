import Dexie, { type ObservabilitySet } from 'dexie'
import { BackupFailure, type backupService } from './backup-client'
import { backupScope } from './backup-scope'
import { createSnapshot } from './backup-snapshot'
import type { Settings } from './config'
import type { AppDB } from './db'

type Snapshot = Awaited<ReturnType<typeof createSnapshot>>
export async function uploadSnapshot(
  db: AppDB,
  settings: Settings,
  active: () => boolean,
  selection: {
    client: ReturnType<typeof backupService>
    revision: string
    cancel: AbortController
    id?: ReturnType<typeof crypto.randomUUID>
  },
  secret: string,
  confirm: (details: Omit<Snapshot, 'bytes'> & { size: number }, signal: AbortSignal) => Promise<boolean>,
) {
  const { client, revision, cancel } = selection
  const { signal } = cancel
  const sources = Object.entries(backupScope)
    .filter(([name, kind]) => kind === 'projection' || name === 'deletion' || name === 'retention')
    .map(([name]) => 'idb://' + db.name + '/' + name + '/')
  const stop = () => cancel.abort()
  const changed = (parts: ObservabilitySet) => {
    if (Object.keys(parts).some((part) => sources.some((source) => part.startsWith(source)))) stop()
  }
  const current = () => !signal.aborted && db.isOpen() && active()
  let snapshot: Snapshot | undefined
  Dexie.on('storagemutated', changed)
  db.on('close', stop)
  try {
    if (!current()) throw new BackupFailure('cancelled')
    snapshot = await createSnapshot(db, settings, current, signal)
    const { bytes, counts, removedDefaults } = snapshot
    if (!current()) throw new BackupFailure('cancelled')
    const approved = await confirm({ counts, removedDefaults, size: bytes.length + 28 }, signal)
    if (!current()) throw new BackupFailure('cancelled')
    if (!approved) return
    return await client.put(revision, secret, bytes, selection.id)
  } finally {
    snapshot?.bytes.fill(0)
    db.on.close.unsubscribe(stop)
    Dexie.on.storagemutated.unsubscribe(changed)
  }
}
