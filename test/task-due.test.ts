// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { deleteAllData, localDay } from '../src/db'
import { claimDue } from '../src/task-due'
import { changeTask, createSuggestedTask, createTask, type TaskFields } from '../src/tasks'
import { configured, harness, settle } from './helpers/ui'

const today = localDay(Date.now())
const fields: TaskFields = { category: '個人', title: '非公開の提出先', due: today, urgent: false }
const active = () => true
afterEach(() => {
  vi.restoreAllMocks()
})
it('notifies without title and records phone and lens independently', async () => {
  const h = await harness()
  const lens = vi.fn((_id: string, _label: string) => false)
  h.env.controller.reminder = lens
  await createSuggestedTask(h.db, fields, active)
  const notices = () => h.overlays.toasts.filter((t) => t.message.includes('今日が期限'))
  await vi.waitFor(() => expect(notices()).toHaveLength(1))
  expect(JSON.stringify([notices(), lens.mock.calls])).not.toContain(fields.title)
  expect(lens).toHaveBeenCalledWith(expect.any(String), '今日が期限のやることあり')
  const task = (await h.db.tasks.toArray())[0]!
  expect(task.phoneDay).toBe(today)
  expect(task.lensDay).toBeUndefined()
  lens.mockImplementation((id) => !!id)
  window.dispatchEvent(new Event('pagehide'))
  window.dispatchEvent(new Event('pageshow'))
  await vi.waitFor(async () => expect((await h.db.tasks.get(task.id))?.lensDay).toBe(today))
  expect(notices()).toHaveLength(1)
  expect(await h.db.reminders.count()).toBe(0)
  expect(await changeTask(h.db, task, 'done', active)).toBe('saved')
})
it('defers until private mode ends and prioritizes timed reminders', async () => {
  const h = await harness(configured({ privateMode: true }))
  const lens = vi.fn((_id: string, _label: string) => false)
  h.env.controller.reminder = lens
  await h.db.reminders.add({ id: 'timed', at: Date.now() - 1000, title: '出発' })
  await createSuggestedTask(h.db, fields, active)
  await settle()
  expect(lens.mock.calls.some(([id]) => id)).toBe(false)
  await h.store.update((s) => ({ ...s, privateMode: false }))
  await vi.waitFor(() => expect(lens).toHaveBeenCalledWith('timed', expect.stringContaining('出発')))
  expect(lens.mock.calls.some(([, label]) => label.includes('今日が期限'))).toBe(false)
  await h.db.reminders.clear()
  await vi.waitFor(() => expect(lens).toHaveBeenCalledWith(expect.any(String), '今日が期限のやることあり'))
  await deleteAllData(h.db)
  await vi.waitFor(() => expect(lens).toHaveBeenLastCalledWith('', ''))
})
it.each(['done', 'dismiss', 'remove', 'reschedule', 'clear', 'ordinary'])('does not notify on %s', async (op) => {
  const h = await harness()
  window.dispatchEvent(new Event('pagehide'))
  await (op === 'ordinary' ? createTask : createSuggestedTask)(h.db, fields, active)
  const row = (await h.db.tasks.toArray())[0]!
  if (op !== 'ordinary')
    await changeTask(
      h.db,
      row,
      op === 'reschedule' || op === 'clear'
        ? { ...fields, due: op === 'clear' ? null : '2099-03-20' }
        : (op as 'done' | 'dismiss' | 'remove'),
      active,
    )
  const lens = vi.fn((id: string) => !!id)
  h.env.controller.reminder = lens
  window.dispatchEvent(new Event('pageshow'))
  await settle(20)
  expect(lens.mock.calls.some(([id]) => id)).toBe(false)
  expect(h.overlays.toasts.some((t) => t.message.includes('今日が期限'))).toBe(false)
})
it('rejects stale groups, aborted claims and duplicate phone claims across views', async () => {
  const { db } = await harness(configured({ privateMode: true }))
  await createSuggestedTask(db, fields, active)
  const row = (await db.tasks.toArray())[0]!
  await createSuggestedTask(db, { ...fields, title: '別の用事' }, active)
  expect(await claimDue(db, today, 'phoneDay', [row.id], active)).toBe(false)
  const ids = await db.tasks.where('due').equals(today).primaryKeys()
  let calls = 0
  await expect(claimDue(db, today, 'phoneDay', ids, () => ++calls === 1)).rejects.toThrow()
  expect((await db.tasks.get(row.id))?.phoneDay).toBeUndefined()
  const results = await Promise.all([1, 2].map(() => claimDue(db, today, 'phoneDay', ids, active)))
  expect(results.filter(Boolean)).toHaveLength(1)
})
it('rechecks a changed local date on resume and suppresses rollback', async () => {
  const h = await harness()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(+new Date(2027, 3, 20, 23, 59))
  await createSuggestedTask(h.db, { ...fields, due: '2027-04-21' }, active)
  await settle()
  const notices = () => h.overlays.toasts.filter((t) => t.message.includes('今日が期限'))
  expect(notices()).toHaveLength(0)
  clock.mockReturnValue(+new Date(2027, 3, 21, 0, 1))
  window.dispatchEvent(new Event('pageshow'))
  await vi.waitFor(() => expect(notices()).toHaveLength(1))
  const task = (await h.db.tasks.toArray())[0]!
  clock.mockReturnValue(+new Date(2027, 3, 20, 23, 59))
  await changeTask(h.db, task, { ...fields, due: '2027-04-20' }, active)
  window.dispatchEvent(new Event('pageshow'))
  await settle(20)
  expect(notices()).toHaveLength(1)
})
it('keeps the deadline notice separate from simultaneous timed notices in Ionic', async () => {
  const { ionicOverlays } = await import('../src/ui/ionic')
  const { toastController } = await import('@ionic/core/components')
  const h = await harness()
  window.dispatchEvent(new Event('pagehide'))
  const create = vi
    .spyOn(toastController, 'create')
    .mockImplementation(async () => ({ present: async () => {} }) as HTMLIonToastElement)
  h.env.overlays.toast = ionicOverlays(() => h.env).toast
  await h.db.reminders.add({ id: 'a', at: Date.now() - 1000, title: '出発' })
  await createSuggestedTask(h.db, fields, active)
  window.dispatchEvent(new Event('pageshow'))
  await vi.waitFor(() => expect(create.mock.calls.length).toBeGreaterThanOrEqual(2))
  const position = (text: string) => create.mock.calls.find(([o]) => String(o?.message).includes(text))?.[0]?.position
  expect(position('出発')).toBe('top')
  expect(position('今日が期限')).toBe('middle')
})
