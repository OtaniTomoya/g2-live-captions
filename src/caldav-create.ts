import { reservedTodo } from './caldav-discovery'
import type { AppDB } from './db'
import { caldavAccount } from './personal-task-account'
import { reviewChoice } from './task-choice'
import { reserveTaskCreation, resolveTaskCreation, type Selection } from './task-links'
import { taskObservation } from './task-sync'
import { TaskExpired, type TaskRow } from './tasks'

export class CaldavUnsent extends Error {}
type Context = Omit<Parameters<typeof reservedTodo>[0], 'review'>
export function caldavCreation(db: AppDB, context: Context, target: Selection, name: string) {
  const selection = structuredClone(target)
  const { settings, signal, verify } = context
  const active = () =>
    context.active() &&
    !signal.aborted &&
    !settings.privateMode &&
    selection.service === 'caldav' &&
    settings.caldav?.generation === selection.account
  const owner = { settings, active }
  async function check(id?: string) {
    if (!active()) throw new TaskExpired()
    const review = await reviewChoice(db, selection.account, 'caldav')
    if (
      review.generation !== selection.generation ||
      review.list !== selection.list ||
      review.pending !== id ||
      (!id && review.stamp !== selection.importStamp) ||
      !(await verify(settings, review)) ||
      !active()
    )
      throw new TaskExpired()
    return { ...context, active, review }
  }
  async function finish(id: string, result: Parameters<typeof resolveTaskCreation>[3]) {
    await check(id)
    await db.transaction('rw', [db.caldavEpoch, db.taskSelections, db.taskLinks, db.tasks, db.deletion], async () => {
      if (!(await caldavAccount.current(db, selection.account))) throw new TaskExpired()
      await resolveTaskCreation(db, selection, id, result, owner)
    })
  }
  async function create(row: TaskRow) {
    const reviewed = structuredClone(row)
    await check()
    const attempt = await reserveTaskCreation(db, selection, reviewed, owner)
    let dispatched = false
    try {
      const authorization = await check(attempt.id)
      let prepared = false
      const result = await reservedTodo(
        {
          ...authorization,
          verify: async (settings, review) => {
            if (!(await verify(settings, review))) return false
            if (!prepared) return true
            return db.transaction(
              'r',
              [db.caldavEpoch, db.taskSelections, db.taskLinks, db.tasks, db.deletion],
              async () => {
                const saved = await db.taskSelections.get('caldav')
                const current = await db.tasks.get(reviewed.id)
                return (
                  !!current &&
                  current.revision === reviewed.revision &&
                  saved?.pending?.id === attempt.id &&
                  saved.pending.local === reviewed.id &&
                  saved.pending.revision === reviewed.revision &&
                  !(await db.taskLinks.get(reviewed.id)) &&
                  !(await db.deletion.count()) &&
                  (await caldavAccount.current(db, selection.account)) &&
                  JSON.stringify(review) === JSON.stringify(await reviewChoice(db, selection.account, 'caldav')) &&
                  active()
                )
              },
            )
          },
        },
        name,
        attempt.id,
        async () => {
          const value = await attempt.take()
          prepared = true
          return value
        },
        () => {
          dispatched = true
        },
      )
      const { remote, version, value } = result
      await finish(attempt.id, { remote, version, value })
    } catch (error) {
      if (dispatched) throw error
      // Release only our never-dispatched reservation even if the screen has closed.
      await resolveTaskCreation(db, selection, attempt.id, 'abandon', { settings, active: () => true })
      throw new CaldavUnsent()
    }
  }
  async function recover() {
    const pending = selection.pending
    if (!pending) throw new TaskExpired()
    const { id, local, revision } = pending
    const result = await reservedTodo(await check(id), name, id)
    const current = await db.tasks.get(local)
    if (!current || current.revision !== revision || !active()) throw new TaskExpired()
    const observed = taskObservation(current)
    if (
      typeof observed === 'string' ||
      observed.title !== result.value.title ||
      observed.due !== result.value.due ||
      observed.done !== result.value.done
    )
      throw new TaskExpired()
    return { row: current, value: structuredClone(result.value), apply: async () => finish(id, await result.verify()) }
  }
  async function abandon() {
    if (!selection.pending) throw new TaskExpired()
    await finish(selection.pending.id, 'abandon')
  }
  return { create, recover, abandon }
}
