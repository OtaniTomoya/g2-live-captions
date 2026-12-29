import { caldavTasks, changeLinkedTodo, deletedTodo, selectedCaldavName } from './caldav-discovery'
import type { AppDB } from './db'
import { caldavAccount } from './personal-task-account'
import { reviewChoice } from './task-choice'
import { commitIncoming, reserveLinkedWrite, resolveLinkedWrite, type Selection } from './task-links'
import { compareLinkedTask, taskObservation, validSharedTask } from './task-sync'
import { TaskExpired } from './tasks'

export async function clearCaldavWrite(db: AppDB, context: Context, generation: string, local: string, id: string) {
  const { settings, active, verify, signal } = context
  const current = () => active() && !signal.aborted && !settings.privateMode
  const account = settings.caldav?.generation
  if (!account || !current() || !(await verify(settings, await reviewChoice(db, account, 'caldav'))))
    throw new TaskExpired()
  await db.transaction(
    'rw',
    [db.caldavEpoch, db.taskSelections, db.taskLinks, db.tasks, db.deletion, db.minutes, db.sessions, db.retention],
    async () => {
      const target = await db.taskSelections.get('caldav')
      if (
        !target ||
        target.account !== account ||
        target.generation !== generation ||
        !(await caldavAccount.current(db, account)) ||
        (await db.deletion.count())
      )
        throw new TaskExpired()
      await resolveLinkedWrite(db, target, local, id, 'abandon', { settings, active: current })
    },
  )
}
type Context = Omit<Parameters<typeof caldavTasks>[0], 'review'>
export async function linkedCalDAV(db: AppDB, context: Context, target: Selection, local: string) {
  const selection = structuredClone(target)
  const { settings, signal, verify } = context
  const active = () =>
    context.active() &&
    !signal.aborted &&
    !settings.privateMode &&
    selection.service === 'caldav' &&
    settings.caldav?.generation === selection.account
  const owner = { settings, active }
  const link = await db.taskLinks.get(local)
  const expected = await db.tasks.get(local)
  const value = taskObservation(expected)
  if (
    !active() ||
    !link ||
    !expected ||
    link.generation !== selection.generation ||
    typeof value === 'string' ||
    !validSharedTask(value, settings)
  )
    throw new TaskExpired()
  const check = async (id?: string) => {
    const review = await reviewChoice(db, selection.account, 'caldav')
    if (
      !active() ||
      review.generation !== selection.generation ||
      review.list !== selection.list ||
      !(await verify(settings, review))
    )
      throw new TaskExpired()
    const current = await db.taskLinks.get(local)
    if (
      !current ||
      current.write?.id !== id ||
      current.generation !== selection.generation ||
      current.remote !== link.remote ||
      (!id && current.stamp !== link.stamp) ||
      !active()
    )
      throw new TaskExpired()
    return { ...context, active, review }
  }
  const finish = async (id: string, result: Parameters<typeof resolveLinkedWrite>[4], current = active) => {
    await check(id)
    await db.transaction(
      'rw',
      [db.caldavEpoch, db.taskSelections, db.taskLinks, db.tasks, db.deletion, db.minutes, db.sessions, db.retention],
      async () => {
        if (!(await caldavAccount.current(db, selection.account))) throw new TaskExpired()
        await resolveLinkedWrite(db, selection, local, id, result, { settings, active: current })
      },
    )
  }
  const pending = link.write
  const load = async () => {
    if (pending && (pending.result === 'deleted' || pending.revision !== expected.revision)) throw new TaskExpired()
    const source = await check(pending?.id)
    const name = await selectedCaldavName(source)
    const batch = await caldavTasks(source)
    const item = batch.items?.find((row) => row.remote === link.remote)
    if (!item || !active()) throw new TaskExpired()
    const { remote, version, value: incoming } = item
    const observed = { remote, version, value: incoming }
    if (pending) {
      if (
        !pending.priorVersion ||
        pending.priorVersion === version ||
        compareLinkedTask(incoming, pending.result, undefined, settings).kind !== 'same'
      )
        throw new TaskExpired()
      return {
        name,
        incoming,
        kind: 'recover' as const,
        apply: async () => {
          if ((await selectedCaldavName(source)) !== name || !(await item.verify())) throw new TaskExpired()
          await finish(pending.id, observed)
        },
      }
    }
    const plan = compareLinkedTask(value, incoming, link.baseline, settings)
    const remove =
      expected.revision === link.revision &&
      compareLinkedTask('deleted', incoming, link.baseline, settings, version === link.version).kind === 'deleteRemote'
    const update = plan.kind === 'updateRemote' || plan.kind === 'updateBoth' ? plan.value : null
    const send = async (approved: NonNullable<typeof update> | 'deleted') => {
      await check()
      const attempt = await reserveLinkedWrite(
        db,
        { selection, expected, stamp: link.stamp, ...observed, approved },
        owner,
      )
      let dispatched = false
      try {
        const authorized = await check(attempt.id)
        const result = await changeLinkedTodo(
          {
            ...authorized,
            verify: async (settings, review) => {
              if (!(await verify(settings, review))) return false
              return db.transaction(
                'r',
                [db.caldavEpoch, db.taskSelections, db.taskLinks, db.tasks, db.deletion],
                async () => {
                  const current = await db.taskLinks.get(local)
                  return (
                    current?.write?.id === attempt.id &&
                    (await db.tasks.get(local))?.revision === expected.revision &&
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
          observed,
          attempt.take,
          () => {
            dispatched = true
          },
        )
        await finish(attempt.id, result)
      } catch (error) {
        if (!dispatched)
          await resolveLinkedWrite(db, selection, local, attempt.id, 'abandon', { settings, active: () => true })
        throw error
      }
    }
    return {
      name,
      incoming,
      kind: plan.kind,
      update,
      apply: update ? () => send(update) : undefined,
      remove: remove ? () => send('deleted') : undefined,
    }
  }
  const deletion = async () => {
    if (
      (pending && pending.result !== 'deleted') ||
      compareLinkedTask(value, 'deleted', link.baseline, settings, expected.revision === link.revision).kind !==
        'deleteLocal'
    )
      throw new TaskExpired()
    const evidence = await deletedTodo(await check(pending?.id), link.remote, link.version)
    return {
      name: evidence.name,
      apply: async () => {
        await check(pending?.id)
        const live = await evidence.confirm()
        if (pending) return finish(pending.id, { remote: link.remote, deleted: true }, live)
        await check()
        await db.transaction(
          'rw',
          [
            db.caldavEpoch,
            db.taskSelections,
            db.taskLinks,
            db.tasks,
            db.deletion,
            db.minutes,
            db.sessions,
            db.retention,
          ],
          async () => {
            if (!(await caldavAccount.current(db, selection.account))) throw new TaskExpired()
            await commitIncoming(
              db,
              {
                kind: 'deleteLocal',
                expected,
                selection,
                stamp: link.stamp,
                remote: link.remote,
                version: link.version,
              },
              settings,
              live,
            )
          },
        )
      },
    }
  }
  return {
    expected,
    value,
    load,
    deletion,
    pending,
    abandon: pending ? () => finish(pending.id, 'abandon') : undefined,
  }
}
