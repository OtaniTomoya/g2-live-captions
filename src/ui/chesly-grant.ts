import type { Settings } from '../config'
import type { AppDB } from '../db'
import { type Mode, ModeSchema } from '../modes'
import type { LiveSession } from './controller'
export type InboxSession = Pick<LiveSession, 'mode' | 'id' | 'persisted' | 'phase'>
export function matchesInbox(mode: Mode, value: Mode | undefined) {
  return (
    !!value &&
    !!mode.inboxes &&
    value.id === mode.id &&
    value.name === mode.name &&
    JSON.stringify(value.inboxes) === JSON.stringify(mode.inboxes)
  )
}
export function currentInbox(db: AppDB, settings: Settings, live: InboxSession | null) {
  return db.transaction('r', db.modes, db.sessions, db.deletion, async () => {
    if (settings.privateMode || !settings.chesly || (await db.deletion.count())) return false
    if (!live) return true
    const { mode, id, phase, persisted } = live
    if (phase === 'starting' || !mode.inboxes || mode.inboxes.revision !== settings.chesly.revision) return false
    const saved = ModeSchema.safeParse(await db.modes.get(mode.id))
    if (!saved.success || !matchesInbox(mode, saved.data)) return false
    if (!persisted) return true
    const row = await db.sessions.get(id)
    return row?.endedAt === null && row.modeId === mode.id && row.inboxConsent === mode.inboxes.consent
  })
}
