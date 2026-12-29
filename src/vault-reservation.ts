import type { Settings } from './config'
import type { AppDB } from './db'
import { type VaultNote, vaultMarkdown } from './vault'

type Service = 'obsidian' | 'github' | 'webdav'
type Outcome<S extends Service> = Exclude<NonNullable<VaultNote[S]>['status'], 'pending'>
type Request<S extends Service> = {
  service: S
  settings: Settings
  note: VaultNote
  markdown: string
  revision: string
  active: () => boolean
  automatic: boolean
  deliver: (attempt: string) => Promise<Outcome<S>>
}

export async function reservedDelivery<S extends Service>(db: AppDB, request: Request<S>) {
  const { service, settings, note, markdown, revision, active, automatic, deliver } = request
  const unchanged = (row: VaultNote) =>
    !row.source && row.sessionId === note.sessionId && vaultMarkdown(row, settings) === markdown
  if (!active() || settings.privateMode || settings[service]?.revision !== revision || !markdown || !unchanged(note))
    return 'cancelled' as const
  const attempt = crypto.randomUUID()
  try {
    const reserved = await db.transaction('rw', db.vault, db.deletion, async () => {
      const current = await db.vault.get(note.id)
      const before = current?.[service]
      if (
        !current ||
        !unchanged(current) ||
        (automatic && before) ||
        before?.attempt !== note[service]?.attempt ||
        before?.status !== note[service]?.status ||
        (await db.deletion.count()) ||
        !active()
      )
        return false
      const now = Date.now()
      if (before?.status === 'pending' && now - before.started < 60000) {
        if (now < before.started) await db.vault.update(note.id, { [service]: { ...before, started: now } })
        return 'waiting' as const
      }
      await db.vault.update(note.id, { [service]: { attempt, revision, started: now, status: 'pending' } })
      return true
    })
    if (reserved === 'waiting') return reserved
    if (!reserved) return 'changed' as const
  } catch {
    return 'storage' as const
  }
  try {
    const status = await deliver(attempt)
    const recorded = await db
      .transaction('rw', db.vault, async () => {
        const current = await db.vault.get(note.id)
        const pending = current?.[service]
        if (!current || pending?.attempt !== attempt || pending.status !== 'pending') return false
        const valid = unchanged(current)
        const count = await db.vault.update(note.id, { [service]: { ...pending, status: valid ? status : 'unknown' } })
        return valid && count === 1
      })
      .catch(() => false)
    if (automatic && (status === 'unsafe' || status === 'access' || (service === 'webdav' && status === 'conflict')))
      return status
    return recorded ? status : ('unknown' as const)
  } catch {
    return 'unknown' as const
  }
}
