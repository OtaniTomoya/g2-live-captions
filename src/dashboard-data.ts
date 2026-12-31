import type { Agenda } from './agenda'
export type DashboardAgenda = Pick<Agenda, 'dashboardStart'> & { subscribe: (fn: () => void) => () => void }

import type { Settings } from './config'
import { dashboardBrief } from './dashboard'
import { type DashboardPermission, readDashboard } from './dashboard-permission'
import type { AppDB } from './db'
import type { Recap } from './recap'
import { readPolicy } from './retention'

type Picked = Extract<DashboardPermission, { state: 'active' }>
export async function dashboardData(
  db: AppDB,
  settings: Settings,
  at: number,
  grant: Picked,
  staging = false,
  agenda?: DashboardAgenda,
) {
  return db.transaction(
    'r',
    [
      db.dashboard,
      db.deletion,
      ...(grant.tasks ? [db.tasks] : []),
      ...(grant.recap ? [db.recaps, db.sessions, db.retention] : []),
    ],
    async () => {
      if (settings.privateMode || (await db.deletion.count())) throw Error()
      const current = await readDashboard(db)
      if (staging) {
        if (current?.state !== 'pending' || current.generation !== grant.generation) throw Error()
      } else if (
        current?.state !== 'active' ||
        current.generation !== grant.generation ||
        current.origin !== grant.origin ||
        current.recap !== grant.recap ||
        current.tasks !== grant.tasks ||
        current.calendar !== grant.calendar
      )
        throw Error()
      const tasks = grant.tasks ? await db.tasks.toArray() : null
      let recap: Recap | undefined
      if (grant.recap) {
        const latest = await db.recaps.orderBy('at').last()
        if (latest) {
          const session = await db.sessions.get(latest.sessionId)
          const retention = await readPolicy(db)
          if (
            session?.endedAt != null &&
            !session.speakerRecapPending &&
            !retention?.pending.some((item) => item.id === latest.sessionId)
          )
            recap = latest
        }
      }
      const start =
        grant.calendar === undefined
          ? undefined
          : grant.calendar === settings.calendar?.generation
            ? (agenda?.dashboardStart(grant.calendar, Date.now()) ?? null)
            : null
      return dashboardBrief(settings, at, tasks, grant.recap ? (recap ?? null) : undefined, start)
    },
  )
}

import type { DashboardStorage } from './dashboard-storage'

export async function publishDashboard(
  db: AppDB,
  native: DashboardStorage,
  settings: Settings,
  grant: Picked,
  current: () => boolean,
  verified: () => Promise<boolean>,
  initial?: { expected: string | undefined },
  agenda?: DashboardAgenda,
) {
  let at: number | undefined
  async function guard() {
    if (!current() || !(await verified()) || !current()) throw Error()
  }
  function transition(prepare: boolean) {
    return async () => {
      await guard()
      await db.transaction('rw', db.dashboard, db.deletion, async () => {
        const value = await readDashboard(db)
        if (prepare) {
          if (value?.generation !== initial?.expected || (value && value.state !== 'off')) throw Error()
        } else if (value?.generation !== grant.generation || value.state !== 'pending') throw Error()
        if ((await db.deletion.count()) || !current()) throw Error()
        await db.dashboard.put(prepare ? { id: 'current', generation: grant.generation, state: 'pending' } : grant)
        if (!current()) throw Error()
      })
    }
  }
  await native.publish(
    async () => {
      await guard()
      at ??= Date.now()
      const text = await dashboardData(db, settings, at, grant, !!initial, agenda)
      if (!current()) throw Error()
      return text
    },
    initial ? { prepare: transition(true), commit: transition(false) } : undefined,
  )
}
