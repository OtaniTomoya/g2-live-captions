import type { AppDB } from './db'
import { googleTaskAccountCurrent, selectGoogleTaskList } from './google-task-account'
import { selectTaskList } from './task-links'
import { TaskExpired } from './tasks'

export function reviewChoice(db: AppDB, account: string) {
  return db.transaction('r', db.taskSelections, db.taskLinks, async () => {
    const selection = await db.taskSelections.get('google')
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
  return db.transaction('rw', [db.googleTasksEpoch, db.taskSelections, db.taskLinks, db.deletion], async () => {
    if (!active() || JSON.stringify(before) !== JSON.stringify(await reviewChoice(db, before.account)))
      throw new TaskExpired()
    if (!next) return selectTaskList(db, 'google', before.generation, null, active)
    if (next.account !== before.account || !(await googleTaskAccountCurrent(db, next.account)) || !active())
      throw new TaskExpired()
    if (next.list === before.list) return
    await selectGoogleTaskList(db, before.generation, next, active)
  })
}
