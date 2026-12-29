// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { TASKS_SCOPE } from '../src/calendar-connection'
import { newResetId } from '../src/config'
import { TASKS_WORKERS } from '../src/providers'
import { $, click, configured, disabled, harness, settle, top } from './helpers/ui'

const origin = 'https://tasks.invalid'
const workers = TASKS_WORKERS as Set<string>
const envelope = 'A'.repeat(16) + '.' + 'b'.repeat(32)
const record = { origin, envelope, generation: newResetId() }
const token = { access: 'access-fixture', scope: TASKS_SCOPE, envelope, expiresIn: 60 }
const response = (value: unknown) => new Response(JSON.stringify(value))
const send = vi.fn<typeof fetch>()
beforeEach(() => {
  workers.add(origin)
  vi.stubGlobal('origin', 'https://app.invalid')
  vi.stubGlobal('fetch', send.mockReset())
})
afterEach(() => {
  workers.delete(origin)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
async function page(saved = false) {
  const h = await harness({ ...configured(), googleTasks: saved ? record : null })
  if (saved) await h.db.googleTasksEpoch.put({ id: 'current', revision: record.generation })
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-googleTasks"]'))
  return h
}
const byId = (id: string) => $('[data-testid="' + id + '"]')
const waitForButton = async (id: string) => vi.waitFor(() => expect(disabled(byId(id))).toBe(false))
const entry = { id: 'inbox', title: '仕事' }
const lists = (items: (typeof entry)[], nextPageToken?: string) =>
  response({ kind: 'tasks#taskLists', items, nextPageToken })
async function openPicker() {
  const h = await page(true)
  await waitForButton('lists-open')
  await click(byId('lists-open'))
  expect(send).not.toHaveBeenCalled()
  return h
}
it('requires confirmation across duplicate names and can forget the selection offline', async () => {
  const h = await openPicker()
  send
    .mockResolvedValueOnce(response(token))
    .mockResolvedValueOnce(lists([{ ...entry, id: 'other' }], 'cursor'))
    .mockResolvedValueOnce(lists([entry]))
    .mockResolvedValueOnce(response(entry))
  await click(byId('lists-load'))
  await waitForButton('lists-next')
  await click(byId('lists-next'))
  await waitForButton('list-2')
  expect(byId('list-2').textContent).toContain(entry.title)
  h.overlays.confirmAnswers.push(false)
  await click(byId('list-2'))
  expect(send).toHaveBeenCalledTimes(3)
  expect(await h.db.taskSelections.count()).toBe(0)
  await click(byId('list-2'))
  await waitForButton('lists-open')
  expect(await h.db.taskSelections.get('google')).toMatchObject({ list: entry.id })
  expect(top().textContent).not.toContain(entry.title)
  await click(byId('lists-open'))
  await click(byId('lists-clear'))
  await waitForButton('lists-open')
  expect(await h.db.taskSelections.count()).toBe(0)
  expect(send).toHaveBeenCalledTimes(4)
})
it('refuses renamed candidates and clears the page', async () => {
  const h = await openPicker()
  send
    .mockResolvedValueOnce(response(token))
    .mockResolvedValueOnce(lists([entry]))
    .mockResolvedValueOnce(response({ ...entry, title: '変更' }))
  await click(byId('lists-load'))
  await waitForButton('list-1')
  await click(byId('list-1'))
  await vi.waitFor(() => expect(top().textContent).toContain('リストが変わりました'))
  expect(top().textContent).not.toContain(entry.title)
  expect(await h.db.taskSelections.count()).toBe(0)
})
it.each(['cover', 'pagehide', 'private', 'disconnect', 'settings'])('closes a pending read on %s', async (reason) => {
  const h = await openPicker()
  let release!: (value: Response) => void
  send.mockResolvedValueOnce(response(token)).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve
      }),
  )
  await click(byId('lists-load'))
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
  if (reason === 'cover') top().closest('.ion-page')!.dispatchEvent(new Event('ionViewWillLeave'))
  else if (reason === 'pagehide') window.dispatchEvent(new Event('pagehide'))
  else
    await h.store.update((s) => ({
      ...s,
      ...(reason === 'private' ? { privateMode: true } : reason === 'disconnect' ? { googleTasks: null } : {}),
    }))
  await settle()
  expect(send.mock.calls[1]![1]?.signal?.aborted).toBe(true)
  release(lists([entry]))
  await settle()
  expect(top().textContent).not.toContain(entry.title)
  expect(await h.db.taskSelections.count()).toBe(0)
})
it('drops the page if the persisted connection expires during discovery', async () => {
  const h = await openPicker()
  send.mockResolvedValueOnce(response(token)).mockImplementationOnce(async () => {
    await h.db.googleTasksEpoch.put({ id: 'current', revision: null })
    return lists([entry])
  })
  await click(byId('lists-load'))
  await vi.waitFor(() => expect(top().textContent).toContain('接続が無効になりました'))
  expect(top().textContent).not.toContain(entry.title)
})
it('makes no further requests after an authorization failure until manual retry', async () => {
  await openPicker()
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(new Response('private error', { status: 401 }))
  await click(byId('lists-load'))
  await vi.waitFor(() => expect(top().textContent).toContain('Googleの許可'))
  expect(top().textContent).not.toContain('private error')
  expect(send).toHaveBeenCalledTimes(2)
  await settle()
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(lists([]))
  await click(byId('lists-load'))
  await vi.waitFor(() => expect(top().textContent).toContain('このページにリストはありません'))
  expect(send).toHaveBeenCalledTimes(4)
})
it('discards a delayed confirmation following account replacement', async () => {
  const h = await openPicker()
  let release!: (value: Response) => void
  send
    .mockResolvedValueOnce(response(token))
    .mockResolvedValueOnce(lists([entry]))
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve
        }),
    )
  await click(byId('lists-load'))
  await waitForButton('list-1')
  await click(byId('list-1'))
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3))
  await h.store.update((s) => ({ ...s, googleTasks: null }))
  await h.store.update((s) => ({ ...s, googleTasks: { ...record, generation: newResetId() } }))
  release(response(entry))
  await settle()
  expect(await h.db.taskSelections.count()).toBe(0)
  expect(top().textContent).not.toContain(entry.title)
})
it('reports pending work before offline removal and refuses an approval after a concurrent change', async () => {
  const h = await page(true)
  const initial = {
    service: 'google' as const,
    account: record.generation,
    list: 'one',
    generation: crypto.randomUUID(),
    importStamp: crypto.randomUUID(),
    pending: { local: 'a', id: crypto.randomUUID(), revision: 1 },
  }
  await h.db.taskSelections.put(initial)
  await vi.waitFor(() => expect(top().textContent).toContain('選択済み'))
  await click(byId('lists-open'))
  const changed = { ...initial, pending: { ...initial.pending, id: crypto.randomUUID() } }
  const confirm = vi.spyOn(h.overlays, 'confirm').mockImplementationOnce(async () => {
    await h.db.taskSelections.put(changed)
    return true
  })
  await click(byId('lists-clear'))
  await vi.waitFor(() => expect(top().textContent).toContain('処理できませんでした'))
  expect(confirm.mock.calls[0]?.[0].message).toContain('未確認の処理1件')
  expect(await h.db.taskSelections.get('google')).toEqual(changed)
  await click(byId('lists-clear'))
  await waitForButton('lists-open')
  expect(await h.db.taskSelections.count()).toBe(0)
  expect(send).not.toHaveBeenCalled()
})
it('isolates list titles from numbering and preserves whitespace and literal markup', async () => {
  await openPicker()
  const title = 'مهمة  <strong>文字</strong>'
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(lists([{ ...entry, title }]))
  await click(byId('lists-load'))
  await waitForButton('list-1')
  const label = byId('list-1').querySelector('bdi')
  expect(label?.textContent).toBe(title)
  expect(label?.children).toHaveLength(0)
})
it.each(['select', 'clear'])('dismisses an unfinished %s confirmation on page hide', async (action) => {
  const h = await openPicker()
  if (action === 'clear') {
    await h.db.taskSelections.put({
      service: 'google',
      account: record.generation,
      list: 'one',
      generation: crypto.randomUUID(),
      importStamp: crypto.randomUUID(),
    })
    await waitForButton('lists-clear')
  } else {
    send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(lists([entry]))
    await click(byId('lists-load'))
    await waitForButton('list-1')
  }
  const confirm = vi.spyOn(h.overlays, 'confirm').mockImplementationOnce(
    ({ signal }) =>
      new Promise((resolve) => {
        signal?.addEventListener('abort', () => resolve(false), { once: true })
      }),
  )
  await click(byId(action === 'clear' ? 'lists-clear' : 'list-1'))
  expect(confirm).toHaveBeenCalledOnce()
  window.dispatchEvent(new Event('pagehide'))
  await settle()
  expect(confirm.mock.calls[0]?.[0].signal?.aborted).toBe(true)
  expect(await h.db.taskSelections.count()).toBe(action === 'clear' ? 1 : 0)
})
it.each(['pending', 'visible'])('invalidates a %s page on revocation with unchanged settings', async (state) => {
  const h = await openPicker()
  let release!: (r: Response) => void
  send.mockResolvedValueOnce(response(token)).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve
      }),
  )
  await click(byId('lists-load'))
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
  if (state === 'visible') {
    release(lists([entry], 'next'))
    await waitForButton('lists-next')
  }
  await h.db.googleTasksEpoch.put({ id: 'current', revision: null })
  await vi.waitFor(() => expect(top().querySelector('[data-testid="lists-load"]')).toBeNull())
  expect(top().textContent).not.toContain(entry.title)
  if (state === 'pending') {
    expect(send.mock.calls[1]![1]?.signal?.aborted).toBe(true)
    release(lists([entry]))
    await settle()
    expect(top().textContent).not.toContain(entry.title)
  }
})
