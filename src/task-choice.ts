import type { AppDB } from './db'
import { googleTaskAccountCurrent, selectGoogleTaskList } from './google-task-account'
import { selectTaskList } from './task-links'
import { TaskExpired } from './tasks'
import { selectTodoistProject, todoistCurrent } from './todoist-account'

export function reviewChoice(db: AppDB, account: string, service: 'google' | 'todoist' = 'google') {
  return db.transaction('r', db.taskSelections, db.taskLinks, async () => {
    const selection = await db.taskSelections.get(service)
    if (selection && selection.account !== account) throw new TaskExpired()
    const links: string[] = []
    let unresolved = Number(!!selection?.pending)
    if (selection)
      await db.taskLinks
        .where('generation')
        .equals(selection.generation)
        .each((row) => {
          links.push(row.stamp)
          if (row.write) unresolved++
        })
    return {
      service,
      account,
      generation: selection?.generation,
      list: selection?.list,
      stamp: selection?.importStamp,
      pending: selection?.pending?.id,
      links,
      unresolved,
    }
  })
}
export type ChoiceReview = Awaited<ReturnType<typeof reviewChoice>>

export function commitChoice(
  db: AppDB,
  review: ChoiceReview,
  target: { account: string; list: string } | null,
  active: () => boolean,
) {
  const before = structuredClone(review)
  const next = target && { ...target }
  const service = before.service
  const todoist = service === 'todoist'
  return db.transaction(
    'rw',
    [todoist ? db.todoistEpoch : db.googleTasksEpoch, db.taskSelections, db.taskLinks, db.deletion],
    async () => {
      if (!active() || JSON.stringify(before) !== JSON.stringify(await reviewChoice(db, before.account, service)))
        throw new TaskExpired()
      if (todoist && !(await todoistCurrent(db, before.account))) throw new TaskExpired()
      if (!next) return selectTaskList(db, service, before.generation, null, active)
      if (
        next.account !== before.account ||
        (!todoist && !(await googleTaskAccountCurrent(db, next.account))) ||
        !active()
      )
        throw new TaskExpired()
      if (next.list === before.list) return
      await (todoist ? selectTodoistProject : selectGoogleTaskList)(db, before.generation, next, active)
    },
  )
}
