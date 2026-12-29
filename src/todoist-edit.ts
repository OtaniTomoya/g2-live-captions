import Dexie from 'dexie'
import type { AppDB } from './db'
import { reserveLinkedWrite, resolveLinkedWrite, type Selection } from './task-links'
import { type SharedTask, taskObservation } from './task-sync'
import { TaskExpired } from './tasks'
import { todoistCurrent } from './todoist-account'
import { todoistWriteExclusion } from './todoist-observation'
import { todoistItems } from './todoist-projects'

type Source = Parameters<typeof todoistItems>[0]
type Item = Extract<Awaited<ReturnType<ReturnType<typeof todoistItems>['linked']>>, { title: string }>['item']
type Approval = Parameters<typeof reserveLinkedWrite>[1]
function importsChange(row: Approval['expected'] | undefined, approved: SharedTask) {
  const local = taskObservation(row)
  return (
    typeof local === 'string' ||
    local.title !== approved.title ||
    local.done !== approved.done ||
    local.due !== approved.due
  )
}
export function todoistEdit(db: AppDB, source: Source, target: Selection) {
  const selection = structuredClone(target)
  const { account, generation } = selection
  const { settings } = source
  const reader = todoistItems(source, selection, () => db.taskSelections.get('todoist'))
  const owner = { settings, active: reader.active }
  async function check() {
    if (
      Dexie.currentTransaction ||
      selection.service !== 'todoist' ||
      account !== source.account ||
      !reader.active() ||
      !(await source.verifyTodoist(settings)) ||
      !(await todoistCurrent(db, account)) ||
      !reader.active()
    )
      throw new TaskExpired()
  }
  async function finish(local: string, id: string, result: Item | 'abandon') {
    await check()
    await db.transaction(
      'rw',
      [db.todoistEpoch, db.taskSelections, db.taskLinks, db.tasks, db.minutes, db.sessions, db.retention, db.deletion],
      async () => {
        if (!(await todoistCurrent(db, account))) throw new TaskExpired()
        await resolveLinkedWrite(db, selection, local, id, result, owner)
      },
    )
  }
  async function reconcile(local: string, id: string, title?: string) {
    await check()
    const link = await db.taskLinks.get(local)
    if (!link || link.generation !== generation || link.write?.id !== id || link.write.result === 'deleted')
      throw new TaskExpired()
    const fresh = await reader.linked(link.remote, link.version, link.baseline.done)
    if ('error' in fresh || (title !== undefined && fresh.title !== title)) throw new TaskExpired()
    if (fresh.hasParent !== false && importsChange(await db.tasks.get(local), link.write.result))
      throw new TaskExpired()
    await finish(local, id, fresh.item)
  }
  async function apply(input: {
    title: string
    item: Item
    approved: Approval['approved']
    expected: Approval['expected']
    stamp: string
    exclusive: boolean
  }) {
    const { title, item, approved, expected, stamp, exclusive } = structuredClone(input)
    if (
      !exclusive ||
      approved === 'deleted' ||
      approved.done !== item.value.done ||
      todoistWriteExclusion(settings, source.token, approved, item.value.title)
    )
      throw new TaskExpired()
    await check()
    const id = await reader.edit(title, item, importsChange(expected, approved), async () => {
      await check()
      return reserveLinkedWrite(
        db,
        { selection, expected, stamp, remote: item.remote, value: item.value, version: item.version, approved },
        owner,
      )
    })
    await reconcile(expected.id, id, title)
  }
  return { apply, reconcile, abandon: (local: string, id: string) => finish(local, id, 'abandon') }
}
