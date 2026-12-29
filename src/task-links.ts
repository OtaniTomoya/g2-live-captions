import Dexie from 'dexie'
import { z } from 'zod'
import type { Settings } from './config'
import type { AppDB } from './db'
import { SECRET_FORMATS } from './secret-formats'
import { applyIncomingTask } from './task-apply'
import { compareLinkedTask, proposeNewTask, type SharedTask, taskObservation } from './task-sync'
import { TaskExpired, type TaskRow } from './tasks'

const serviceSchema = z.enum(['google', 'todoist', 'caldav'])
const opaque = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,512}$/)
  .refine((value) => !SECRET_FORMATS.some((format) => value.search(format) >= 0))
const target = z.strictObject({ account: opaque, list: opaque })
type Service = z.infer<typeof serviceSchema>
export type Selection = z.infer<typeof target> & {
  service: Service
  generation: string
  importStamp: string
  pending?: Attempt
}
export type TaskLink = {
  local: string
  generation: string
  remote: string
  version: string
  baseline: SharedTask
  revision: number
  stamp: string
  write?: LinkedWrite
}

async function forgetLinks(db: AppDB, old: Selection) {
  if (old.pending) await expireOtherPreviews(db, old.service)
  await db.taskLinks.where('generation').equals(old.generation).delete()
}

export function resetTaskConnections(db: AppDB) {
  return db.transaction(
    'rw',
    [db.caldavEpoch, db.todoistEpoch, db.googleTasksEpoch, db.taskSelections, db.taskLinks, db.deletion],
    async () => {
      if (await db.deletion.get('all')) throw new TaskExpired()
      await db.taskLinks.clear()
      await db.taskSelections.clear()
      await db.todoistEpoch.put({ id: 'current', revision: null })
      await db.caldavEpoch.put({ id: 'current', revision: null })
      await db.googleTasksEpoch.put({ id: 'current', revision: null })
    },
  )
}
export function selectTaskList(
  db: AppDB,
  service: Service,
  previous: string | undefined,
  next: z.infer<typeof target> | null,
  active: () => boolean,
  reason: 'choice' | 'disconnect' = 'choice',
) {
  const selected = next === null ? null : target.parse(next)
  serviceSchema.parse(service)
  return db.transaction('rw', [db.taskSelections, db.taskLinks, db.deletion], async () => {
    const old = await db.taskSelections.get(service)
    if (
      !active() ||
      old?.generation !== previous ||
      (service === 'caldav' && selected === null && reason === 'disconnect'
        ? await db.deletion.get('all')
        : await db.deletion.count())
    )
      throw new TaskExpired()
    if (old) await forgetLinks(db, old)
    const selection = selected
      ? { ...selected, service, generation: crypto.randomUUID(), importStamp: crypto.randomUUID() }
      : null
    if (selection) await db.taskSelections.put(selection)
    else await db.taskSelections.delete(service)
    if (!active()) throw new TaskExpired()
    return selection
  })
}
type Bound = { expected: TaskRow; stamp: string }
type Receipt = { selection: Selection; remote: string; version: string } & (
  | { kind: 'createLocal'; value: SharedTask }
  | ({ kind: 'updateLocal'; value: SharedTask } & Bound)
  | ({ kind: 'same'; value: SharedTask } & Bound)
  | ({ kind: 'deleteLocal' } & Bound)
)
export function commitIncoming(db: AppDB, receipt: Receipt, settings: Settings, active: () => boolean) {
  const change = structuredClone(receipt)
  const { selection, remote, version } = change
  const { generation, service } = selection
  const current = () => !settings.privateMode && active()
  return db.transaction(
    'rw',
    [db.taskSelections, db.taskLinks, db.tasks, db.minutes, db.sessions, db.retention, db.deletion],
    async () => {
      const saved = await selected(db, selection)
      if (!current() || !opaque.safeParse(remote).success || !opaque.safeParse(version).success) throw new TaskExpired()
      const link = await db.taskLinks.where({ generation, remote }).first()
      if (change.kind === 'createLocal') {
        if (
          saved.pending ||
          !saved.importStamp ||
          saved.importStamp !== selection.importStamp ||
          link ||
          proposeNewTask('remote', change.value, settings).kind !== 'createLocal'
        )
          throw new TaskExpired()
      } else {
        if (!link || link.write || link.local !== change.expected.id || link.stamp !== change.stamp)
          throw new TaskExpired()
        const plan = compareLinkedTask(
          taskObservation(change.expected),
          change.kind === 'deleteLocal' ? 'deleted' : change.value,
          link.baseline,
          settings,
          link.revision === change.expected.revision,
        )
        if (plan.kind !== change.kind) throw new TaskExpired()
      }
      const local = change.kind === 'same' ? change.expected.id : await applyIncomingTask(db, change, settings, current)
      if (change.kind !== 'deleteLocal') {
        const row = await db.tasks.get(local)
        if (!row) throw new TaskExpired()
        if (
          change.kind === 'same' &&
          (row.revision !== change.expected.revision ||
            row.sessionId !== change.expected.sessionId ||
            row.minuteId !== change.expected.minuteId ||
            compareLinkedTask(taskObservation(row), change.value, undefined, settings).kind !== 'same')
        )
          throw new TaskExpired()
        await db.taskLinks.put({
          local,
          generation,
          remote,
          version,
          revision: row.revision,
          baseline: change.value,
          stamp: crypto.randomUUID(),
        })
      }
      if (change.kind === 'createLocal') await db.taskSelections.update(service, { importStamp: crypto.randomUUID() })
      if (!current()) throw new TaskExpired()
      return local
    },
  )
}

type Attempt = { local: string; revision: number; id: string }
type Owner = { settings: Settings; active: () => boolean }
function available(owner: Owner) {
  if (owner.settings.privateMode || !owner.active()) throw new TaskExpired()
}
async function selected(db: AppDB, selection: Selection) {
  const saved = await db.taskSelections.get(selection.service)
  if (
    !saved ||
    saved.generation !== selection.generation ||
    saved.account !== selection.account ||
    saved.list !== selection.list ||
    (await db.deletion.count())
  )
    throw new TaskExpired()
  return saved
}
async function outgoing(db: AppDB, local: string, revision: number, owner: Owner) {
  const row = await db.tasks.get(local)
  if (!row || row.revision !== revision || (await db.taskLinks.get(local))) throw new TaskExpired()
  const plan = proposeNewTask('local', taskObservation(row), owner.settings)
  if (plan.kind !== 'createRemote') throw new TaskExpired()
  return plan.value
}
// Only three services. Invalidate previews on the other lists too, including
// those opened while a now-abandoned creation was still pending.
async function expireOtherPreviews(db: AppDB, service: Service) {
  await db.taskSelections
    .filter((row) => row.service !== service)
    .modify((row) => {
      row.importStamp = crypto.randomUUID()
    })
}
export async function reserveTaskCreation(db: AppDB, target: Selection, expected: TaskRow, owner: Owner) {
  if (Dexie.currentTransaction) throw new TaskExpired()
  const selection = structuredClone(target)
  const { id: local, revision } = expected
  const reviewed = taskObservation(expected)
  return db.transaction('rw', [db.taskSelections, db.taskLinks, db.tasks, db.deletion], async () => {
    const saved = await selected(db, selection)
    if (
      saved.pending ||
      !saved.importStamp ||
      saved.importStamp !== selection.importStamp ||
      (await db.taskSelections.toArray()).some((row) => row.pending?.local === local)
    )
      throw new TaskExpired()
    const value = await outgoing(db, local, revision, owner)
    if (compareLinkedTask(reviewed, value, undefined, owner.settings).kind !== 'same') throw new TaskExpired()
    const pending = { local, revision, id: crypto.randomUUID() }
    available(owner)
    await expireOtherPreviews(db, saved.service)
    await db.taskSelections.put({ ...saved, pending, importStamp: crypto.randomUUID() })
    available(owner)
    let unused = true
    return {
      id: pending.id,
      take: async () => {
        if (Dexie.currentTransaction || !unused) throw new TaskExpired()
        unused = false
        const payload = await taskForDispatch(db, selection, pending.id, owner)
        available(owner)
        return payload
      },
    }
  })
}
type Resolution = { remote: string; version: string; value: SharedTask }
export async function resolveTaskCreation(
  db: AppDB,
  target: Selection,
  id: string,
  verified: Resolution | 'abandon',
  owner: Owner,
) {
  const selection = structuredClone(target)
  const result = structuredClone(verified)
  return db.transaction('rw', [db.taskSelections, db.taskLinks, db.tasks, db.deletion], async () => {
    const { pending, ...saved } = await selected(db, selection)
    if (!pending || pending.id !== id) throw new TaskExpired()
    available(owner)
    if (result !== 'abandon') {
      const { remote, version, value } = result
      const { local, revision } = pending
      const current = await outgoing(db, local, revision, owner)
      if (
        !opaque.safeParse(remote).success ||
        !opaque.safeParse(version).success ||
        compareLinkedTask(current, value, undefined, owner.settings).kind !== 'same'
      )
        throw new TaskExpired()
      await db.taskLinks.add({
        remote,
        version,
        local,
        revision,
        baseline: current,
        generation: saved.generation,
        stamp: crypto.randomUUID(),
      })
    }
    await expireOtherPreviews(db, saved.service)
    await db.taskSelections.put({ ...saved, importStamp: crypto.randomUUID() })
    available(owner)
  })
}
async function taskForDispatch(db: AppDB, target: Selection, id: string, owner: Owner) {
  const selection = structuredClone(target)
  return db.transaction('r', [db.taskSelections, db.taskLinks, db.tasks, db.deletion], async () => {
    const { pending } = await selected(db, selection)
    if (!pending || pending.id !== id) throw new TaskExpired()
    const value = await outgoing(db, pending.local, pending.revision, owner)
    available(owner)
    return value
  })
}

type LinkedWrite = { priorVersion?: string; id: string; revision: number; result: SharedTask | 'deleted' }
type Approval = Bound & Resolution & { selection: Selection; approved: SharedTask | 'deleted' }
function agrees(a: SharedTask, b: SharedTask, settings: Settings) {
  return compareLinkedTask(a, b, undefined, settings).kind === 'same'
}
async function verifyLinked(db: AppDB, approval: Approval, owner: Owner, attempt?: string) {
  const { expected, selection, remote, version, value, approved, stamp } = approval
  await selected(db, selection)
  const link = await db.taskLinks.get(expected.id)
  const row = await db.tasks.get(expected.id)
  if (
    !link ||
    !row ||
    link.generation !== selection.generation ||
    link.remote !== remote ||
    !opaque.safeParse(version).success ||
    link.stamp !== stamp ||
    link.write?.id !== attempt ||
    row.revision !== expected.revision ||
    row.sessionId !== expected.sessionId ||
    row.minuteId !== expected.minuteId ||
    compareLinkedTask(taskObservation(row), taskObservation(expected), undefined, owner.settings).kind !== 'same'
  )
    throw new TaskExpired()
  const deleting = approved === 'deleted'
  const plan = compareLinkedTask(
    deleting ? 'deleted' : taskObservation(row),
    value,
    link.baseline,
    owner.settings,
    version === link.version,
  )
  if (deleting) {
    if (plan.kind !== 'deleteRemote' || row.revision !== link.revision) throw new TaskExpired()
  } else if (
    (plan.kind !== 'updateRemote' && plan.kind !== 'updateBoth') ||
    !agrees(plan.value, approved, owner.settings)
  )
    throw new TaskExpired()
  available(owner)
  return link
}

export async function reserveLinkedWrite(db: AppDB, review: Approval, owner: Owner) {
  if (Dexie.currentTransaction) throw new TaskExpired()
  const approval = structuredClone(review)
  const tables = [db.taskSelections, db.taskLinks, db.tasks, db.deletion]
  const write: LinkedWrite = {
    id: crypto.randomUUID(),
    revision: approval.expected.revision,
    ...(approval.selection.service === 'caldav' ? { priorVersion: approval.version } : {}),
    result: approval.approved,
  }
  await db.transaction('rw', tables, async () => {
    const link = await verifyLinked(db, approval, owner)
    approval.stamp = crypto.randomUUID()
    await db.taskLinks.put({ ...link, stamp: approval.stamp, write })
    available(owner)
  })
  let unused = true
  return {
    id: write.id,
    take: async () => {
      if (Dexie.currentTransaction || !unused) throw new TaskExpired()
      unused = false
      await db.transaction('r', tables, () => verifyLinked(db, approval, owner, write.id))
      available(owner)
      const { approved, value, version, remote } = approval
      if (approved === 'deleted') return { remote, version, kind: 'delete' as const }
      const patch: Partial<SharedTask> = {}
      if (approved.title !== value.title) patch.title = approved.title
      if (approved.due !== value.due) patch.due = approved.due
      if (approved.done !== value.done) patch.done = approved.done
      return { remote, version, kind: 'update' as const, patch }
    },
  }
}

export async function resolveLinkedWrite(
  db: AppDB,
  target: Selection,
  local: string,
  id: string,
  verified: Resolution | { remote: string; deleted: true } | 'abandon',
  owner: Owner,
) {
  const selection = structuredClone(target)
  const result = structuredClone(verified)
  return db.transaction(
    'rw',
    [db.taskSelections, db.taskLinks, db.tasks, db.minutes, db.sessions, db.retention, db.deletion],
    async () => {
      await selected(db, selection)
      const existing = await db.taskLinks.get(local)
      if (!existing || existing.generation !== selection.generation || !existing.write || existing.write.id !== id)
        throw new TaskExpired()
      const { write, ...link } = existing
      available(owner)
      if (result === 'abandon') {
        await db.taskLinks.put({ ...link, stamp: crypto.randomUUID() })
      } else {
        const expected = await db.tasks.get(local)
        if (!expected || expected.revision !== write.revision || result.remote !== link.remote) throw new TaskExpired()
        const { settings, active } = owner
        if (write.result === 'deleted') {
          if (!('deleted' in result) || result.deleted !== true) throw new TaskExpired()
          await applyIncomingTask(db, { kind: 'deleteLocal', expected }, settings, active)
        } else {
          if (
            'deleted' in result ||
            !opaque.safeParse(result.version).success ||
            !agrees(write.result, result.value, settings)
          )
            throw new TaskExpired()
          if (compareLinkedTask(taskObservation(expected), result.value, undefined, settings).kind !== 'same') {
            await applyIncomingTask(db, { kind: 'updateLocal', expected, value: result.value }, settings, active)
          }
          const row = await db.tasks.get(local)
          if (!row) throw new TaskExpired()
          await db.taskLinks.put({
            ...link,
            revision: row.revision,
            baseline: result.value,
            version: result.version,
            stamp: crypto.randomUUID(),
          })
        }
      }
      available(owner)
    },
  )
}
