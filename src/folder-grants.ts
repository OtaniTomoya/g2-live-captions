import type { AppDB } from './db'
import type { Mode } from './modes'
import { type VaultOwner, vaultGrant } from './vault'
import type { FolderHandle } from './vault-directory'

export type FolderGrant = {
  mode: string
  local: string
  consent: string
  grantedAt: number
  directory: FolderHandle
}
export function ambiguousFolderMode(mode: Mode, modes: readonly Mode[]) {
  const label = (s: string) =>
    s
      .normalize('NFKC')
      .replace(/[\s\p{Default_Ignorable_Code_Point}]+/gu, '')
      .toLowerCase()
  return modes.some((m) => m.id !== mode.id && label(m.name) === label(mode.name))
}
export async function connectFolder(
  db: AppDB,
  mode: Mode,
  previous: string | undefined,
  directory: FolderHandle,
  owner: VaultOwner,
) {
  const local = vaultGrant(mode, owner.settings)
  if (!local || !owner.active() || (await directory.queryPermission({ mode: 'readwrite' })) !== 'granted') throw Error()
  const grant: FolderGrant = {
    mode: mode.id,
    local: local.consent,
    consent: crypto.randomUUID(),
    grantedAt: Date.now(),
    directory,
  }
  await db.transaction('rw', db.modes, db.folderGrants, db.deletion, async () => {
    const saved = await db.modes.get(mode.id)
    if (
      !saved ||
      saved.name !== mode.name ||
      saved.vaultAuto?.revision !== local.revision ||
      ambiguousFolderMode(saved, await db.modes.toArray()) ||
      vaultGrant(saved, owner.settings)?.consent !== local.consent ||
      (await db.folderGrants.get(mode.id))?.consent !== previous ||
      (await db.deletion.count()) ||
      !owner.active()
    )
      throw Error()
    await db.folderGrants.put(grant)
    if (!owner.active()) throw Error()
  })
}
export function disconnectFolder(db: AppDB, mode: string, consent: string) {
  return db.transaction('rw', db.folderGrants, async () => {
    if ((await db.folderGrants.get(mode))?.consent !== consent) throw Error()
    await db.folderGrants.delete(mode)
  })
}

import type { VaultNote } from './vault'
import { copyDirectory } from './vault-directory'
export async function deliverFolder(
  db: AppDB,
  sessionId: string,
  grant: FolderGrant,
  note: VaultNote | undefined,
  owner: VaultOwner,
) {
  let outcome: NonNullable<import('./db').SessionRow['folderOutcome']> = 'skipped'
  if (note && note.sessionId === sessionId && owner.active() && !owner.settings.privateMode) {
    try {
      const dir = grant.directory
      if ((await db.folderGrants.get(grant.mode))?.consent === grant.consent && owner.active()) {
        if ((await dir.queryPermission({ mode: 'readwrite' })) !== 'granted') outcome = 'permission'
        else {
          const result = await copyDirectory(
            db,
            { dir, rows: [note], create: [note.id], same: 0, empty: 0, conflicts: 0 },
            owner,
            undefined,
            grant,
          )
          outcome = result.written === 1 ? 'verified' : 'conflict'
        }
      }
    } catch {
      outcome = 'unconfirmed'
    }
  }
  await db.transaction('rw', db.sessions, db.deletion, async () => {
    if (!(await db.deletion.count()) && (await db.sessions.get(sessionId))?.folderOutcome === 'unconfirmed')
      await db.sessions.update(sessionId, { folderOutcome: outcome })
  })
}
