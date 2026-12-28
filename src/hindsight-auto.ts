import { liveQuery } from 'dexie'
import type { Settings } from './config'
import type { AppDB } from './db'
import { validDestination } from './hindsight'
import { deliverPreview, previewSpeech } from './hindsight-send'
import type { Mode } from './modes'

export function autoGrant(mode: Mode | undefined, settings: Settings) {
  const conn = settings.hindsight
  const grant = mode?.hindsight
  if (
    settings.privateMode ||
    !conn ||
    !mode ||
    mode.noSave ||
    grant?.mode !== mode.id ||
    grant.revision !== conn.revision ||
    !validDestination(conn, settings)
  )
    return
  return grant
}
export async function sendOnEnd(
  db: AppDB,
  id: string,
  grant: NonNullable<Mode['hindsight']>,
  settings: Settings,
  signal: AbortSignal,
  active: () => boolean,
  verify: () => Promise<boolean>,
) {
  const abort = new AbortController()
  const owner = { settings, signal: AbortSignal.any([signal, abort.signal]), active }
  const check = async () => {
    const row = await db.sessions.get(id)
    const mode = await db.modes.get(grant.mode)
    return (
      !!row &&
      row.modeId === grant.mode &&
      !row.mergeId &&
      !row.imported &&
      !row.saveIncomplete &&
      autoGrant(mode, settings)?.consent === grant.consent &&
      !(await db.deletion.count())
    )
  }
  const sub = liveQuery(() => check().catch(() => false)).subscribe({
    next: (ok) => {
      if (!ok) abort.abort()
    },
    error: () => abort.abort(),
  })
  try {
    const preview = await previewSpeech(db, id, owner)
    if (!preview || preview.previous || !(await check())) return
    await deliverPreview(db, preview, { ...owner, automatic: grant.consent, verify })
  } finally {
    sub.unsubscribe()
  }
}
