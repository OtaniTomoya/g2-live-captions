import Dexie from 'dexie'
import { prepareHistory } from './backup-restore'
import { backupScope } from './backup-scope'
import { SnapshotError } from './backup-snapshot'
import { readDaily } from './chesly-daily'
import type { Settings } from './config'
import { readDashboard } from './dashboard-permission'
import type { AppDB } from './db'
import { readDigest } from './digest-ledger'
import { BUILTIN_MODES } from './modes'
import { readPolicy } from './retention'

export async function restoreDatabase(
  db: AppDB,
  bytes: Uint8Array,
  settings: Settings,
  active: () => boolean,
  signal: AbortSignal,
  approvedAISettings: () => Settings | undefined,
  retention?: { revision: string; days: number },
) {
  const check = () => {
    if (signal.aborted || !active()) throw new SnapshotError('cancelled')
    if (settings.privateMode || approvedAISettings?.() !== settings) throw new SnapshotError('unavailable')
  }
  try {
    if (Dexie.currentTransaction) throw new SnapshotError('unavailable')
    check()
    const rows = prepareHistory(bytes, settings)
    check()
    await db.transaction('rw', db.tables, async (tx) => {
      const cancel = () => tx.abort()
      signal.addEventListener('abort', cancel, { once: true })
      tx.on('complete', () => signal.removeEventListener('abort', cancel))
      tx.on('abort', () => signal.removeEventListener('abort', cancel))
      check()
      const unavailable = () => {
        throw new SnapshotError('unavailable')
      }
      if (db.tables.length !== Object.keys(backupScope).length) unavailable()
      for (const table of db.tables) {
        check()
        if (!Object.hasOwn(backupScope, table.name)) unavailable()
        switch (table.name) {
          case 'usage':
          case 'noteEpoch':
          case 'obsEpoch':
          case 'googleTasksEpoch':
          case 'todoistEpoch':
          case 'caldavEpoch':
          case 'davEpoch':
          case 'githubEpoch':
          case 'voiceClock':
          case 'speechModel':
          case 'speechFiles':
          case 'voiceModel':
          case 'voiceFiles':
          case 'lensPreferences':
          case 'briefPreferences':
            break
          case 'cheslyDigest': {
            const digest = await readDigest(db)
            if (digest?.grant) unavailable()
            await db.cheslyDigest.put({
              id: 'current',
              generation: crypto.randomUUID(),
              grant: null,
              last: digest?.last ?? null,
            })
            break
          }
          case 'cheslyDaily': {
            const daily = await readDaily(db)
            if (daily?.grant) unavailable()
            await db.cheslyDaily.put({
              id: 'current',
              generation: crypto.randomUUID(),
              grant: null,
              last: daily?.last ?? null,
            })
            break
          }
          case 'dashboard': {
            const grant = await readDashboard(db)
            if (grant && grant.state !== 'off') unavailable()
            // Invalidate any consent prompt opened before the restored tasks appeared.
            await db.dashboard.put({ id: 'current', state: 'off', generation: crypto.randomUUID() })
            break
          }
          case 'retention': {
            const policy = await readPolicy(db)
            if (policy?.pending.length || policy?.revision !== retention?.revision || policy?.days !== retention?.days)
              unavailable()
            break
          }
          case 'modes': {
            const count = await db.modes.count()
            if (!count) break
            if (count !== BUILTIN_MODES.length) unavailable()
            const keys = BUILTIN_MODES.map((m) => m.id)
            const current = await db.modes.bulkGet(keys)
            if (JSON.stringify(current) !== JSON.stringify(BUILTIN_MODES)) unavailable()
            await db.modes.bulkDelete(keys)
            break
          }
          default:
            if (await table.count()) unavailable()
        }
      }
      for (const [name, kind] of Object.entries(backupScope)) {
        if (kind !== 'projection') continue
        check()
        const table = db.table(name)
        if (name === 'recapSettings' && !rows.recapSettings.custom.length && !rows.recapSettings.defaults.length)
          continue
        const values =
          name === 'recapSettings' ? [rows.recapSettings] : rows[name as Exclude<keyof typeof rows, 'recapSettings'>]
        await table.bulkAdd(values)
        if ((await table.count()) !== values.length) throw new SnapshotError('invalid')
      }
      check()
    })
  } catch (e) {
    if (signal.aborted) throw new SnapshotError('cancelled')
    if (e instanceof SnapshotError) throw e
    throw new SnapshotError('invalid')
  }
}
