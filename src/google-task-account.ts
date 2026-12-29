import { validResetId } from './config'
import type { AppDB } from './db'
import { selectTaskList } from './task-links'
import { TaskExpired } from './tasks'

export async function googleTaskAccountCurrent(db: AppDB, account: string) {
  return validResetId(account) && (await db.googleTasksEpoch.get('current'))?.revision === account
}

export function replaceGoogleTaskAccount(
  db: AppDB,
  previous: string | null,
  next: string | null,
  active: () => boolean,
) {
  return db.transaction('rw', [db.googleTasksEpoch, db.taskSelections, db.taskLinks, db.deletion], async () => {
    const revision = (await db.googleTasksEpoch.get('current'))?.revision ?? null
    if (
      !active() ||
      (await db.deletion.count()) ||
      (next !== null && (!validResetId(next) || next === previous)) ||
      (revision !== null && revision !== previous)
    )
      throw new TaskExpired()
    const selection = await db.taskSelections.get('google')
    if (selection) await selectTaskList(db, 'google', selection.generation, null, active)
    await db.googleTasksEpoch.put({ id: 'current', revision: next })
    if (!active()) throw new TaskExpired()
  })
}

export function selectGoogleTaskList(
  db: AppDB,
  previous: string | undefined,
  target: { account: string; list: string },
  active: () => boolean,
) {
  const chosen = { ...target }
  return db.transaction('rw', [db.googleTasksEpoch, db.taskSelections, db.taskLinks, db.deletion], async () => {
    if (!(await googleTaskAccountCurrent(db, chosen.account))) throw new TaskExpired()
    return selectTaskList(db, 'google', previous, chosen, active)
  })
}
