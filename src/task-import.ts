import Dexie from 'dexie'
import type { Settings } from './config'
import type { AppDB } from './db'
import { googleTaskAccountCurrent } from './google-task-account'
import type { googleTaskItems, Item } from './google-task-items'
import { caldavAccount } from './personal-task-account'
import { commitIncoming, type Selection } from './task-links'
import { compareLinkedTask, proposeNewTask, taskObservation } from './task-sync'
import { TaskExpired, type TaskRow } from './tasks'
import { todoistCurrent } from './todoist-account'
import type { todoistItems } from './todoist-projects'

type Removal = ReturnType<ReturnType<typeof todoistItems>['deletion']>
export type CaldavReader = {
  service: 'caldav'
  generation: string
  account: string
  list: string
  verify: (item: Item) => Promise<{ ok: true } | { error: 'changed' }>
}
type Reader =
  | CaldavReader
  | Removal
  | ReturnType<typeof googleTaskItems>
  | ReturnType<typeof todoistItems>
  | ReturnType<ReturnType<typeof todoistItems>['completed']>
type Owner = {
  db: AppDB
  settings: Settings
  active: () => boolean
  verified: () => Promise<boolean>
  rejectAccess?: () => void
}
type Blocked = { kind: 'pending' | 'conflict' | 'upload'; expected?: TaskRow }
type Receipt = Parameters<typeof commitIncoming>[1]
async function check(db: AppDB, selection: Selection) {
  const saved = await db.taskSelections.get(selection.service)
  if (
    !['google', 'todoist', 'caldav'].includes(selection.service) ||
    !saved ||
    saved.account !== selection.account ||
    saved.list !== selection.list ||
    saved.generation !== selection.generation ||
    (selection.service === 'caldav' && saved.importStamp !== selection.importStamp) ||
    (await db.deletion.count()) ||
    !(await (selection.service === 'caldav'
      ? caldavAccount.current
      : selection.service === 'todoist'
        ? todoistCurrent
        : googleTaskAccountCurrent)(db, selection.account))
  )
    throw new TaskExpired()
  return saved
}
export async function reviewImport(owner: Owner, chosen: Selection, observation: Item, reader: Reader) {
  const { db, settings, active, verified } = owner
  const selection = structuredClone(chosen)
  const item = structuredClone(observation)
  const { remote, value, version } = item
  const caldav = selection.service === 'caldav'
  const todoist = selection.service === 'todoist'
  if (
    reader.service !== selection.service ||
    (reader.service === 'caldav' && (reader.generation !== selection.generation || value === 'deleted')) ||
    (reader.service === 'todoist' &&
      (reader.generation !== selection.generation ||
        ('baseline' in reader
          ? value !== 'deleted' || remote !== reader.remote
          : value === 'deleted' || value.done !== 'range' in reader)))
  )
    throw new TaskExpired()
  const current = () =>
    active() &&
    !settings.privateMode &&
    (caldav ? settings.caldav : todoist ? settings.todoist : settings.googleTasks)?.generation === selection.account
  if (reader.account !== selection.account || reader.list !== selection.list || !current() || Dexie.currentTransaction)
    throw new TaskExpired()
  const tables = [
    db.taskSelections,
    db.taskLinks,
    caldav ? db.caldavEpoch : todoist ? db.todoistEpoch : db.googleTasksEpoch,
    db.tasks,
    db.deletion,
  ]
  const receipt = await db.transaction('r', tables, async (): Promise<Receipt | Blocked | null> => {
    const saved = await check(db, selection)
    const link = await db.taskLinks.where({ generation: selection.generation, remote }).first()
    const base = { selection, remote, version }
    if (!link) {
      if (saved.pending) return { kind: 'pending' }
      if (
        value === 'deleted' ||
        selection.importStamp !== saved.importStamp ||
        proposeNewTask('remote', value, settings).kind !== 'createLocal'
      )
        return null
      return { ...base, kind: 'createLocal', value }
    }
    if ('baseline' in reader && reader.baseline !== link.version) throw new TaskExpired()
    if (link.write) return { kind: 'pending' }
    const expected = await db.tasks.get(link.local)
    if (!expected) return null
    const { kind } = compareLinkedTask(
      taskObservation(expected),
      value,
      link.baseline,
      settings,
      link.revision === expected.revision,
    )
    if (kind === 'conflict') return { kind, expected }
    if (kind === 'updateRemote' || kind === 'updateBoth') return { kind: 'upload', expected }
    const linked = { ...base, expected, stamp: link.stamp }
    if (kind === 'deleteLocal') return { ...linked, kind }
    if (value !== 'deleted' && (kind === 'same' || kind === 'updateLocal')) return { ...linked, kind, value }
    return null
  })
  if (!current()) throw new TaskExpired()
  if (!receipt) return null
  const row = receipt.kind === 'createLocal' ? undefined : receipt.expected
  const preview = {
    local: row ? taskObservation(row) : null,
    detail: row
      ? {
          category: row.category,
          urgent: row.urgent,
          createdAt: row.createdAt,
          minute: row.minuteId !== undefined,
          imported: row.imported,
        }
      : null,
    incoming: structuredClone(item.value),
    scheduled: item.scheduled,
  }
  if (!('selection' in receipt)) return { ...preview, kind: receipt.kind, apply: undefined }
  let unused = true
  return {
    ...preview,
    kind: receipt.kind,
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
