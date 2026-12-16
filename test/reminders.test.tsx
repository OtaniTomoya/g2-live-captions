// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { expect, it, vi } from 'vitest'
import { deleteAllData } from '../src/db'
import { changeReminder, reminderTime, reminderTitle } from '../src/reminders'
import { $, click, configured, disabled, harness, input, settle, top } from './helpers/ui'

it('§101 validates local minutes and rejects malformed dates', () => {
  expect(reminderTime('2028-02-29T09:45')).toBe(new Date(2028, 1, 29, 9, 45).getTime())
  for (const v of ['2027-02-29T12:00', '2030-01-01T12:00Z', '2030-01-01T24:00', '2030-01-01T12:00:01'])
    expect(reminderTime(v)).toBeUndefined()
})
it('§101 saves and removes a reminder in Today separately from tasks', async () => {
  const h = await harness()
  h.env.nav.selectTab('today')
  await settle()
  await click($('[data-testid=add-reminder]'))
  await input($('[data-testid=reminder-title]'), '資料を返す')
  expect(disabled($('[data-testid=save-reminder]'))).toBe(true)
  const date = $('input[type=datetime-local]') as HTMLInputElement
  date.value = '2099-03-05T20:05'
  date.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  expect(top().textContent).toContain(
    new Intl.DateTimeFormat('ja-JP', { timeZoneName: 'longOffset' })
      .formatToParts(new Date(2099, 2, 5, 20, 5))
      .find((part) => part.type === 'timeZoneName')?.value,
  )
  await click($('[data-testid=save-reminder]'))
  await vi.waitFor(() => expect(top().textContent).toContain('表示待ち'))
  expect(await h.db.tasks.count()).toBe(0)
  expect(await h.db.reminders.toArray()).toMatchObject([
    { title: '資料を返す', at: new Date(2099, 2, 5, 20, 5).getTime() },
  ])
  await click($('[data-testid=remove-reminder]'))
  await vi.waitFor(async () => expect(await h.db.reminders.count()).toBe(0))
})
it('§101 bounds storage and aborts stale saves, deletion clears all', async () => {
  const { env, db } = await harness()
  const next = { at: Date.now() + 60000, title: '提出' }
  expect(reminderTitle(env, 'https://example.invalid/x')).toBe('')
  expect(reminderTitle(env, '字'.repeat(81))).toBe('')
  await expect(changeReminder(env, next, () => false)).rejects.toThrow()
  expect(await db.reminders.count()).toBe(0)
  await db.reminders.bulkAdd(Array.from({ length: 50 }, (_, i) => ({ ...next, id: String(i) })))
  expect(await changeReminder(env, next, () => true)).toBe('changed')
  await deleteAllData(db)
  expect(await db.reminders.count()).toBe(0)
})
it('§101 defers while away, advances only after confirmation and drops erased messages', async () => {
  const h = await harness()
  const received = vi.fn((id: string, _label: string) => id === 'a')
  h.env.controller.reminder = received
  window.dispatchEvent(new Event('pagehide'))
  await h.db.reminders.bulkAdd(['a', 'b'].map((id) => ({ id, title: '提出' + id, at: Date.now() - 500 })))
  await settle()
  expect(received.mock.calls.some(([id]) => !!id)).toBe(false)
  window.dispatchEvent(new Event('pageshow'))
  await vi.waitFor(() => expect(received).toHaveBeenCalledWith('b', expect.stringContaining('提出b')))
  expect((await h.db.reminders.get('a'))?.shown).toBe(true)
  expect((await h.db.reminders.get('b'))?.shown).toBeUndefined()
  expect(h.overlays.toasts.map((t) => t.message)).toContain('通知が2件あります。「今日」で確認してください。')
  await deleteAllData(h.db)
  await vi.waitFor(() => expect(received).toHaveBeenLastCalledWith('', ''))
})

it('§101 resumes overdue reminders after private mode and reports failed acknowledgements', async () => {
  const h = await harness(configured({ privateMode: true }))
  const delivery = vi.fn((id: string) => !!id)
  h.env.controller.reminder = delivery
  await h.db.reminders.add({ id: 'notice', title: '会場確認', at: Date.now() - 1 })
  await settle()
  expect(delivery.mock.calls.some(([id]) => !!id)).toBe(false)
  expect(JSON.stringify(h.overlays.toasts)).not.toContain('会場確認')
  vi.spyOn(h.db.reminders, 'update').mockRejectedValueOnce(new Error())
  await h.store.update((s) => ({ ...s, privateMode: false }))
  await vi.waitFor(() =>
    expect(h.overlays.toasts.map((t) => t.message)).toContain('通知の記録を確認できません。再試行します。'),
  )
  expect((await h.db.reminders.get('notice'))?.shown).toBeUndefined()
  await h.db.reminders.clear()
})
it('§101 rejects bare link forms even without known hosts', async () => {
  const { env } = await harness()
  for (const url of ['example.com', 'example.js/path', '例え．テスト', '１２７.０.０.１', '//example/path'])
    expect(reminderTitle(env, url)).toBe('')
  expect(reminderTitle(env, '資料を確認。提出する')).not.toBe('')
})
it('§101 reports a new read failure after recovery and a separate write failure', async () => {
  const h = await harness()
  const count = () => h.overlays.toasts.filter((t) => t.tone === 'danger').length
  const resume = () => window.dispatchEvent(new Event('pageshow'))
  const fail = () => {
    vi.spyOn(h.db.reminders, 'orderBy').mockImplementationOnce(() => {
      throw new Error()
    })
    resume()
  }
  fail()
  await vi.waitFor(() => expect(count()).toBe(1))
  resume()
  await settle()
  fail()
  await vi.waitFor(() => expect(count()).toBe(2))
  resume()
  await settle()
  h.env.controller.reminder = (id) => !!id
  vi.spyOn(h.db.reminders, 'update').mockRejectedValueOnce(new Error())
  await h.db.reminders.add({ id: 'm', title: '支度', at: Date.now() - 1 })
  await vi.waitFor(() => expect(count()).toBe(3))
  await h.db.reminders.clear()
})

it('§101 accepts numbered instructions and distinguishes Japanese sentences from domains', async () => {
  const { env } = await harness()
  for (const title of [
    'Hotel: 受付で支払い',
    'Profile: 写真を変更',
    '会議は10時。Zoomで参加',
    '1.資料を提出',
    '10:30に集合',
    '資料を確認。提出する',
  ])
    expect(reminderTitle(env, title)).toBe(title)
  for (const link of ['tel:0312345678', '例え。jp', 'mailto:contact@example.invalid', '例え。テスト'])
    expect(reminderTitle(env, link)).toBe('')
})
it('§101 reports a write failure that raced pagehide on return', async () => {
  const h = await harness()
  h.env.controller.reminder = (id) => !!id
  const writes = vi
    .spyOn(h.db.reminders, 'update')
    .mockImplementationOnce(() => {
      window.dispatchEvent(new Event('pagehide'))
      return Dexie.Promise.reject(new Error())
    })
    .mockRejectedValueOnce(new Error())
  await h.db.reminders.add({ id: 'race', title: '資料', at: Date.now() - 1 })
  await vi.waitFor(() => expect(writes).toHaveBeenCalledOnce())
  expect(h.overlays.toasts.some((t) => t.tone === 'danger')).toBe(false)
  window.dispatchEvent(new Event('pageshow'))
  await vi.waitFor(() => expect(writes).toHaveBeenCalledTimes(2))
  expect(h.overlays.toasts.filter((t) => t.tone === 'danger')).toHaveLength(1)
  await h.db.reminders.clear()
})
