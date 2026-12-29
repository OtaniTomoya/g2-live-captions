import Dexie from 'dexie'
import type { Settings } from './config'
import type { AppDB } from './db'
import { googleTaskAccountCurrent } from './google-task-account'
import { googleConditional } from './google-task-conditional'
import { canCreateGoogleTask, googleTaskBody } from './google-task-create'
import { googleTaskItems } from './google-task-items'
import { googleTaskObservation } from './google-task-observation'
import { type Source, taskReader } from './google-task-read'
import { reserveLinkedWrite, resolveLinkedWrite, type Selection } from './task-links'
import { TaskExpired } from './tasks'

type Approval = Parameters<typeof reserveLinkedWrite>[1]
type Resolution = Parameters<typeof resolveLinkedWrite>[4]
type Local = { db: AppDB; settings: Settings; active: () => boolean }
type Owner = { db: AppDB; source: Source; verify: () => Promise<boolean>; rejectAccess: () => void }
async function finish(owner: Local, selection: Selection, local: string, id: string, result: Resolution) {
  const { db, settings, active } = owner
  await db.transaction(
    'rw',
    [
      db.googleTasksEpoch,
      db.tasks,
      db.taskLinks,
      db.taskSelections,
      db.minutes,
      db.sessions,
      db.retention,
      db.deletion,
    ],
    async () => {
      if (
        selection.service !== 'google' ||
        settings.googleTasks?.generation !== selection.account ||
        !(await googleTaskAccountCurrent(db, selection.account))
      )
        throw new TaskExpired()
      await resolveLinkedWrite(db, selection, local, id, result, { settings, active })
    },
  )
}
export function abandonGoogleWrite(owner: Local, target: Selection, local: string, id: string) {
  return finish(owner, structuredClone(target), local, id, 'abandon')
}
export function googleLinked(owner: Owner, target: Selection) {
  const { source, db, verify, rejectAccess } = owner
  const { account, settings, token } = source
  const selection = structuredClone(target)
  const { list, generation } = selection
  const { live } = taskReader(source)
  const localOwner = { settings, active: live, db }
  const reader = googleTaskItems(source, list)
  async function check() {
    if (
      Dexie.currentTransaction ||
      !live() ||
      selection.service !== 'google' ||
      selection.account !== account ||
      settings.googleTasks?.generation !== account ||
      !(await verify())
    )
      throw new TaskExpired()
    const saved = await db.taskSelections.get('google')
    if (
      saved?.generation !== generation ||
      saved.account !== account ||
      saved.list !== list ||
      !(await googleTaskAccountCurrent(db, account)) ||
      !live()
    )
      throw new TaskExpired()
  }
  function fail(error: unknown): never {
    if (error === 'access' && live()) rejectAccess()
    throw new TaskExpired()
  }
  async function reconcile(local: string, id: string) {
    await check()
    const link = await db.taskLinks.get(local)
    if (link?.generation !== generation || link.write?.id !== id) throw new TaskExpired()
    const result = await reader.read(link.remote)
    if ('error' in result) return fail(result.error)
    await check()
    const { remote, version, value } = result
    await finish(
      localOwner,
      selection,
      local,
      id,
      value === 'deleted' ? { remote, deleted: true } : { remote, version, value },
    )
  }
  async function apply(review: Approval) {
    const approval = structuredClone(review)
    const { expected, remote, version, approved, value } = approval
    if (
      approval.selection.generation !== generation ||
      approval.selection.account !== account ||
      approval.selection.service !== 'google' ||
      approval.selection.list !== list
    )
      throw new TaskExpired()
    const deleting = approved === 'deleted'
    if (
      !deleting &&
      !canCreateGoogleTask(source, {
        ...expected,
        title: approved.title,
        due: approved.due,
        status: approved.done ? 'done' : 'open',
      })
    )
      throw new TaskExpired()
    await check()
    try {
      const dispatch = await googleConditional(source, list, remote, check).prepare(
        version,
        value,
        deleting || approved.done !== value.done,
      )
      await check()
      const reservation = await reserveLinkedWrite(db, approval, localOwner)
      await check()
      const change = await reservation.take()
      if (!live()) throw new TaskExpired()
      if (change.kind === 'delete') {
        await dispatch()
        await check()
        await finish(localOwner, selection, expected.id, reservation.id, { remote, deleted: true })
        return
      }
      const response = await dispatch(googleTaskBody(change.patch))
      const item = await googleTaskObservation(response, settings, token)
      if (!item || item.remote !== remote || item.value === 'deleted') throw new TaskExpired()
      await reconcile(expected.id, reservation.id)
    } catch (error) {
      fail(error)
    }
  }
  return { apply, reconcile }
}
