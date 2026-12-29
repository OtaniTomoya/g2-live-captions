import { z } from 'zod'
import { backupCredential } from './backup-credential'
import type { Settings } from './config'
import { type TaskRow, taskFields } from './tasks'

const shared = taskFields.pick({ title: true, due: true }).extend({ done: z.boolean() }).strict()
export type SharedTask = z.infer<typeof shared>
export type Observation = SharedTask | 'deleted' | 'missing'
type Plan =
  | { kind: 'skip' | 'same' | 'forget' | 'deleteLocal' | 'deleteRemote' }
  | { kind: 'conflict'; fields: (keyof SharedTask | 'deletion')[] }
  | { kind: 'createLocal' | 'createRemote' | 'updateLocal' | 'updateRemote' | 'updateBoth'; value: SharedTask }

export function taskObservation(row: TaskRow | undefined): Observation {
  if (!row || (row.status !== 'open' && row.status !== 'done')) return 'missing'
  return { title: row.title, due: row.due, done: row.status === 'done' }
}
export function validSharedTask(value: SharedTask, settings: Settings) {
  const parsed = shared.safeParse(value)
  return parsed.success && parsed.data.title === value.title && !backupCredential(value.title, settings)
}
const keys = ['title', 'due', 'done'] as const
function same(a: SharedTask, b: SharedTask) {
  return keys.every((k) => a[k] === b[k])
}

export function compareLinkedTask(
  local: Observation,
  remote: Observation,
  base: SharedTask | undefined,
  settings: Settings,
  survivingRevisionUnchanged = false,
): Plan {
  if (
    settings.privateMode ||
    local === 'missing' ||
    remote === 'missing' ||
    (local !== 'deleted' && !validSharedTask(local, settings)) ||
    (remote !== 'deleted' && !validSharedTask(remote, settings)) ||
    (base !== undefined && !validSharedTask(base, settings))
  )
    return { kind: 'skip' }
  if (!base) {
    if (local === 'deleted' || remote === 'deleted') return { kind: 'skip' }
    const fields = keys.filter((k) => local[k] !== remote[k])
    return fields.length ? { kind: 'conflict', fields } : { kind: 'same' }
  }
  if (local === 'deleted' || remote === 'deleted') {
    if (local === 'deleted' && remote === 'deleted') return { kind: 'forget' }
    if (
      !survivingRevisionUnchanged ||
      (local !== 'deleted' && !same(local, base)) ||
      (remote !== 'deleted' && !same(remote, base))
    )
      return { kind: 'conflict', fields: ['deletion'] }
    return { kind: local === 'deleted' ? 'deleteRemote' : 'deleteLocal' }
  }
  if (same(local, remote)) return { kind: 'same' }
  const fields = keys.filter((k) => local[k] !== remote[k] && local[k] !== base[k] && remote[k] !== base[k])
  if (fields.length) return { kind: 'conflict', fields }
  const merge = <K extends keyof SharedTask>(key: K) => (local[key] === base[key] ? remote[key] : local[key])
  const value = { title: merge('title'), due: merge('due'), done: merge('done') }
  return { kind: same(local, value) ? 'updateRemote' : same(remote, value) ? 'updateLocal' : 'updateBoth', value }
}
export function proposeNewTask(source: 'local' | 'remote', task: Observation, settings: Settings): Plan {
  if (settings.privateMode || task === 'missing' || task === 'deleted' || !validSharedTask(task, settings))
    return { kind: 'skip' }
  return { kind: source === 'local' ? 'createRemote' : 'createLocal', value: { ...task } }
}
