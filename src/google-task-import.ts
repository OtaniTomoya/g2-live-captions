import Dexie from 'dexie'
import type { Settings } from './config'
import type { AppDB } from './db'
import { googleTaskAccountCurrent } from './google-task-account'
import type { googleTaskItems, Item } from './google-task-items'
import { commitIncoming, type Selection } from './task-links'
import { compareLinkedTask, proposeNewTask, taskObservation } from './task-sync'
import { TaskExpired } from './tasks'

type Reader = ReturnType<typeof googleTaskItems>
type Owner = {
  db: AppDB
  settings: Settings
  active: () => boolean
  verified: () => Promise<boolean>
  rejectAccess?: () => void
}
type Receipt = Parameters<typeof commitIncoming>[1]
async function check(db: AppDB, selection: Selection) {
  const saved = await db.taskSelections.get('google')
  if (
    selection.service !== 'google' ||
    !saved ||
    saved.account !== selection.account ||
    saved.list !== selection.list ||
    saved.generation !== selection.generation ||
    (await db.deletion.count()) ||
    !(await googleTaskAccountCurrent(db, selection.account))
  )
    throw new TaskExpired()
  return saved
}
export async function reviewImport(owner: Owner, chosen: Selection, observation: Item, reader: Reader) {
  const { db, settings, active, verified } = owner
  const selection = structuredClone(chosen)
  const item = structuredClone(observation)
  const { remote, value, version } = item
  const current = () => active() && !settings.privateMode && settings.googleTasks?.generation === selection.account
  if (reader.account !== selection.account || reader.list !== selection.list || !current() || Dexie.currentTransaction)
    throw new TaskExpired()
  const tables = [db.taskSelections, db.taskLinks, db.googleTasksEpoch, db.tasks, db.deletion]
  const receipt = await db.transaction('r', tables, async (): Promise<Receipt | null> => {
    const saved = await check(db, selection)
    const link = await db.taskLinks.where({ generation: selection.generation, remote }).first()
    const base = { selection, remote, version }
    if (!link) {
      if (
        value === 'deleted' ||
        saved.pending ||
        selection.importStamp !== saved.importStamp ||
        proposeNewTask('remote', value, settings).kind !== 'createLocal'
      )
        return null
      return { ...base, kind: 'createLocal', value }
    }
    if (link.write) return null
    const expected = await db.tasks.get(link.local)
    if (!expected) return null
    const { kind } = compareLinkedTask(
      taskObservation(expected),
      value,
      link.baseline,
      settings,
      link.revision === expected.revision,
    )
    const linked = { ...base, expected, stamp: link.stamp }
    if (kind === 'deleteLocal') return { ...linked, kind }
    if (value !== 'deleted' && (kind === 'same' || kind === 'updateLocal')) return { ...linked, kind, value }
    return null
  })
  if (!current()) throw new TaskExpired()
  if (!receipt) return null
  let unused = true
  return {
    kind: receipt.kind,
    local: receipt.kind === 'createLocal' ? null : taskObservation(receipt.expected),
    incoming: structuredClone(item.value),
    scheduled: item.scheduled,
    async apply() {
      if (!unused || !current() || Dexie.currentTransaction) throw new TaskExpired()
      unused = false
      if (!(await verified()) || !current()) throw new TaskExpired()
      await db.transaction('r', tables, () => check(db, selection))
      if (!current()) throw new TaskExpired()
      const fresh = await reader.verify(item)
      if ('error' in fresh) {
        if (fresh.error === 'access' && current()) owner.rejectAccess?.()
        throw new TaskExpired()
      }
      if (!current() || !(await verified()) || !current()) throw new TaskExpired()
      return db.transaction('rw', [...tables, db.minutes, db.sessions, db.retention], async () => {
        await check(db, selection)
        return commitIncoming(db, receipt, settings, current)
      })
    },
  }
}
