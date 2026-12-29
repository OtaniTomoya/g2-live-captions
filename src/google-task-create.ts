import type { Settings } from './config'
import type { AppDB } from './db'
import { googleTaskAccountCurrent } from './google-task-account'
import { googleId, googleTaskItems, type Item } from './google-task-items'
import { googleTaskObservation } from './google-task-observation'
import { type Source, taskReader } from './google-task-read'
import { TASKS_API } from './providers'
import { reserveTaskCreation, resolveTaskCreation, type Selection } from './task-links'
import { type SharedTask, taskObservation, validSharedTask } from './task-sync'
import { TaskExpired, type TaskRow } from './tasks'

type Owner = { db: AppDB; source: Source; verify: () => Promise<boolean>; rejectAccess: () => void }
export function googleTaskBody(value: Partial<SharedTask>, creating = false) {
  const [year, month, day] = value.due?.split('-').map(Number) ?? []
  return JSON.stringify({
    title: value.title,
    ...(value.done !== undefined && { status: value.done ? 'completed' : 'needsAction' }),
    ...(value.due !== undefined &&
      (!creating || value.due !== null) && { deadline: value.due ? { date: { year, month, day } } : null }),
  })
}
export function canCreateGoogleTask(source: Source, reviewed: TaskRow) {
  const { settings, token } = source
  const { unsafe } = taskReader(source)
  const value = taskObservation(reviewed)
  if (
    typeof value === 'string' ||
    !validSharedTask(value, settings) ||
    value.title.length > 1024 ||
    value.due?.startsWith('0000-') ||
    unsafe(value.title) ||
    /[\p{Cc}\p{Bidi_Control}]/u.test(value.title)
  )
    return false
  const visible = value.title.replace(/[\s\p{Default_Ignorable_Code_Point}\p{Cf}\u2800]/gu, '')
  if (!visible || visible.includes(token) || unsafe(googleTaskBody(value))) return false
  return true
}
// Releasing an uncertain attempt is local. It must not require a live access token.
export async function abandonGoogleCreation(
  db: AppDB,
  target: Selection,
  id: string,
  settings: Settings,
  active: () => boolean,
) {
  const selection = structuredClone(target)
  return db.transaction(
    'rw',
    [db.googleTasksEpoch, db.taskSelections, db.taskLinks, db.tasks, db.deletion],
    async () => {
      if (
        selection.service !== 'google' ||
        settings.googleTasks?.generation !== selection.account ||
        !(await googleTaskAccountCurrent(db, selection.account))
      )
        throw new TaskExpired()
      await resolveTaskCreation(db, selection, id, 'abandon', { settings, active })
    },
  )
}
export function googleCreation(owner: Owner, target: Selection) {
  const { db, source, verify, rejectAccess } = owner
  const { account, settings, token } = source
  const selection = structuredClone(target)
  const { list } = selection
  const { live, unsafe, insert } = taskReader(source)
  const reader = googleTaskItems(source, list)
  const active = () =>
    live() &&
    selection.service === 'google' &&
    account === selection.account &&
    settings.googleTasks?.generation === account
  async function check() {
    if (
      !active() ||
      !googleId.safeParse(list).success ||
      unsafe(list) ||
      !(await verify()) ||
      !(await googleTaskAccountCurrent(db, account)) ||
      !active()
    )
      throw new TaskExpired()
  }
  async function resolve(id: string, result: Item) {
    await check()
    await db.transaction(
      'rw',
      [db.googleTasksEpoch, db.taskSelections, db.taskLinks, db.tasks, db.deletion],
      async () => {
        if (!(await googleTaskAccountCurrent(db, account))) throw new TaskExpired()
        const { remote, version, value } = result
        if (value === 'deleted') throw new TaskExpired()
        await resolveTaskCreation(db, selection, id, { remote, version, value }, { settings, active })
      },
    )
  }
  async function reconcile(id: string, item: Item) {
    const reviewed = structuredClone(item)
    await check()
    const row = await db.taskSelections.get('google')
    if (row?.generation !== selection.generation || row.pending?.id !== id || !active()) throw new TaskExpired()
    const result = await reader.verify(reviewed)
    if ('error' in result) {
      if (result.error === 'access' && active()) rejectAccess()
      throw new TaskExpired()
    }
    await resolve(id, result)
  }
  async function create(expected: TaskRow) {
    const reviewed = structuredClone(expected)
    const value = taskObservation(reviewed)
    if (typeof value === 'string' || !canCreateGoogleTask(source, reviewed)) throw new TaskExpired()
    await check()
    const attempt = await reserveTaskCreation(db, selection, reviewed, { settings, active })
    await check()
    const payload = await attempt.take()
    if (!active() || googleTaskBody(payload) !== googleTaskBody(value)) throw new TaskExpired()
    try {
      const response = await insert(TASKS_API + '/tasks/v1/lists/' + list + '/tasks', googleTaskBody(payload, true))
      const result = await googleTaskObservation(response, settings, token)
      if (!result || result.value === 'deleted' || result.scheduled) throw new TaskExpired()
      await reconcile(attempt.id, result)
    } catch (error) {
      if (error === 'access' && active()) rejectAccess()
      throw new TaskExpired()
    }
  }
  return { create, reconcile }
}
