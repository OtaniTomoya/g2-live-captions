import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { AppDB, type SessionRow } from '../src/db'
import { applyIncomingTask } from '../src/task-apply'
import { TaskExpired, type TaskRow } from '../src/tasks'

let db: AppDB
beforeEach(() => {
  db = new AppDB(crypto.randomUUID())
})
afterEach(async () => {
  await db.delete()
})
const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const expected: TaskRow = {
  title: '資料',
  due: null,
  status: 'done',
  category: '仕事',
  urgent: true,
  id: 'a',
  createdAt: 1,
  revision: 3,
}
const value = { title: '更新', due: '2027-01-01', done: false }
const active = () => true
function commit(...args: Parameters<typeof applyIncomingTask>) {
  return db.transaction('rw', [db.taskLinks, db.tasks, db.minutes, db.sessions, db.deletion, db.retention], () =>
    applyIncomingTask(...args),
  )
}
it('requires an enclosing binding transaction', async () => {
  await expect(applyIncomingTask(db, { kind: 'createLocal', value }, settings, active)).rejects.toThrow(TaskExpired)
  expect(await db.tasks.count()).toBe(0)
})
it('uses fresh independent IDs for reviewed imports', async () => {
  const change = { kind: 'createLocal' as const, value }
  const id = await commit(db, change, settings, active)
  expect(await db.tasks.get(id)).toMatchObject({
    category: '個人',
    urgent: false,
    imported: true,
    status: 'open',
    title: value.title,
    due: value.due,
  })
  expect(await commit(db, change, settings, active)).not.toBe(id)
})
it('preserves local fields, reopens and returns status on confirmed deletion', async () => {
  await db.sessions.add({ id: 's', endedAt: 10 } as SessionRow)
  const minuteId = (await db.minutes.add({ sessionId: 's', at: 2, kind: 'todo', text: '元の発言', answer: '' }))!
  const linked = { ...expected, sessionId: 's', minuteId }
  await db.tasks.add(linked)
  await db.retention.put({
    id: 'local',
    days: 30,
    revision: crypto.randomUUID(),
    checked: 10,
    pending: [{ id: 's', end: 10, since: 10 }],
  })
  await commit(db, { kind: 'updateLocal', expected: linked, value }, settings, active)
  expect((await db.retention.get('local'))?.pending).toEqual([])
  const row = (await db.tasks.get(expected.id))!
  expect(row).toEqual({ ...linked, status: 'open', revision: 5, title: value.title, due: value.due })
  await commit(db, { kind: 'deleteLocal', expected: row }, settings, active)
  expect(await db.tasks.count()).toBe(0)
  expect(await db.minutes.get(minuteId)).toMatchObject({ status: 'open', text: '元の発言' })
})
it.each([{ revision: 4 }, { title: '新規' }, { status: 'dismissed' as const }, { urgent: false }, { minuteId: 3 }])(
  'rejects stale local state %#',
  async (patch) => {
    const changed = { ...expected, ...patch }
    await db.tasks.add(changed)
    for (const kind of ['updateLocal', 'deleteLocal'] as const) {
      await expect(commit(db, { kind, expected, value }, settings, active)).rejects.toThrow(TaskExpired)
      expect(await db.tasks.get(expected.id)).toEqual(changed)
    }
  },
)
it('rolls back the complete edit when the binding fails', async () => {
  await db.tasks.add(expected)
  await expect(
    db.transaction('rw', [db.taskLinks, db.tasks, db.minutes, db.sessions, db.deletion, db.retention], async () => {
      await commit(db, { kind: 'updateLocal', expected, value }, settings, active)
      expect((await db.tasks.get('a'))?.status).toBe('open')
      throw new Error('binding')
    }),
  ).rejects.toThrow('binding')
  expect(await db.tasks.get('a')).toEqual(expected)
})
it('rejects revoked, private and unsafe imports', async () => {
  for (const [allowed, privateMode, title] of [
    [false, false, '更新'],
    [true, true, '更新'],
    [true, false, ' '],
  ] as const) {
    await expect(
      commit(db, { kind: 'createLocal', value: { ...value, title } }, { ...settings, privateMode }, () => allowed),
    ).rejects.toThrow(TaskExpired)
  }
  expect(await db.tasks.count()).toBe(0)
})
it('does not consume later edits to the approved draft during a read', async () => {
  const draft = { ...value }
  await db.transaction('rw', [db.taskLinks, db.tasks, db.minutes, db.sessions, db.deletion, db.retention], async () => {
    const result = applyIncomingTask(db, { kind: 'createLocal', value: draft }, settings, active)
    draft.title = '未確認'
    expect((await db.tasks.get(await result))?.title).toBe(value.title)
  })
})
it('rejects imports during a wipe', async () => {
  await db.deletion.put({ scope: 'all', id: 'wipe' })
  await expect(commit(db, { kind: 'createLocal', value }, settings, active)).rejects.toThrow(TaskExpired)
  expect(await db.tasks.count()).toBe(0)
})
it('undoes a write if the screen closes during storage', async () => {
  let open = true
  db.tasks.hook('creating', () => {
    open = false
  })
  await expect(commit(db, { kind: 'createLocal', value }, settings, () => open)).rejects.toThrow(TaskExpired)
  expect(await db.tasks.count()).toBe(0)
})
