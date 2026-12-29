// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { googleTasksClient, TASKS_SCOPE } from '../src/calendar-connection'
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
const ready = async (id: string) => vi.waitFor(() => expect(disabled(byId(id))).toBe(false))
const task = {
  kind: 'tasks#task',
  id: 'one',
  etag: '"v1"',
  status: 'needsAction',
  title: '返却する',
  deadline: { date: { year: 2028, month: 2, day: 29 } },
  due: '2028-02-25T00:00:00Z',
}
async function preview() {
  const h = await page(true)
  await h.db.taskSelections.put({
    service: 'google',
    list: 'work',
    account: record.generation,
    generation: crypto.randomUUID(),
    importStamp: crypto.randomUUID(),
  })
  await ready('tasks-inbox')
  await click(byId('tasks-inbox'))
  expect(send).not.toHaveBeenCalled()
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(response({ kind: 'tasks#tasks', items: [task] }))
  await click(byId('tasks-load'))
  await ready('task-incoming-0')
  await click(byId('task-incoming-0'))
  await ready('tasks-apply')
  expect(top().textContent).toContain('2028-02-29')
  expect(top().textContent).not.toContain('2028-02-25')
  expect(send).toHaveBeenCalledTimes(2)
  return h
}
it('requires explicit approval and reads back the Google task before importing', async () => {
  const h = await preview()
  h.overlays.confirmAnswers.push(false)
  await click(byId('tasks-apply'))
  await ready('tasks-apply')
  expect(send).toHaveBeenCalledTimes(2)
  expect(await h.db.tasks.count()).toBe(0)
  send.mockResolvedValueOnce(response(task))
  await click(byId('tasks-apply'))
  await vi.waitFor(() => expect(top().textContent).toContain('端末に反映しました'))
  expect(await h.db.tasks.toArray()).toMatchObject([{ title: task.title, due: '2028-02-29', status: 'open' }])
  expect(await h.db.taskLinks.count()).toBe(1)
})
it('does not import an item changed after review', async () => {
  const h = await preview()
  send.mockResolvedValueOnce(response({ ...task, title: '変更後' }))
  await click(byId('tasks-apply'))
  await vi.waitFor(() => expect(top().textContent).toContain('反映できませんでした'))
  expect(await h.db.tasks.count()).toBe(0)
  expect(await h.db.taskLinks.count()).toBe(0)
})
async function apply(row: object) {
  send.mockResolvedValueOnce(response(row))
  await click(byId('tasks-apply'))
  await vi.waitFor(() => expect(top().textContent).toContain('端末に反映しました'))
}
async function view(row: object) {
  send.mockResolvedValueOnce(response({ kind: 'tasks#tasks', items: [row] }))
  await click(byId('tasks-load'))
  await ready('task-incoming-0')
  await click(byId('task-incoming-0'))
  await ready('tasks-apply')
}
it('compares both versions, updates and separately confirms explicit removal', async () => {
  const h = await preview()
  await apply(task)
  const done = { ...task, title: '返却した', status: 'completed', etag: '"v2"' }
  await view(done)
  expect(top().textContent).toContain(task.title)
  expect(top().textContent).toContain(done.title)
  expect(byId('tasks-apply').textContent).toContain('端末を更新')
  await apply(done)
  expect(await h.db.tasks.toArray()).toMatchObject([{ title: done.title, status: 'done' }])
  const deleted = { kind: task.kind, id: task.id, deleted: true, etag: '"v3"' }
  await view(deleted)
  expect(top().textContent).toContain(done.title)
  expect(byId('tasks-apply').textContent).toContain('端末から削除')
  h.overlays.confirmAnswers.push(false)
  const confirm = vi.spyOn(h.overlays, 'confirm')
  await click(byId('tasks-apply'))
  await ready('tasks-apply')
  expect(confirm.mock.calls[0]?.[0].destructive).toBe(true)
  expect(await h.db.tasks.count()).toBe(1)
  await apply(deleted)
  expect(await h.db.tasks.count()).toBe(0)
  expect(await h.db.taskLinks.count()).toBe(0)
  send.mockResolvedValueOnce(response({ kind: 'tasks#tasks', items: [deleted] }))
  await click(byId('tasks-load'))
  await vi.waitFor(() => expect(top().textContent).toContain('表示できる項目はありません'))
})
it.each(['cover', 'privacy', 'account', 'list'])('aborts confirmation on %s', async (reason) => {
  const h = await preview()
  const confirm = vi
    .spyOn(h.overlays, 'confirm')
    .mockImplementationOnce(
      ({ signal }) => new Promise((resolve) => signal?.addEventListener('abort', () => resolve(false), { once: true })),
    )
  await click(byId('tasks-apply'))
  if (reason === 'cover') top().closest('.ion-page')!.dispatchEvent(new Event('ionViewWillLeave'))
  if (reason === 'privacy') await h.store.update((s) => ({ ...s, privateMode: true }))
  if (reason === 'account') await h.db.googleTasksEpoch.put({ id: 'current', revision: null })
  if (reason === 'list') await h.db.taskSelections.delete('google')
  await vi.waitFor(() => expect(confirm.mock.calls[0]?.[0].signal?.aborted).toBe(true))
  expect(send).toHaveBeenCalledTimes(2)
  expect(top().textContent).not.toContain(task.title)
  expect(await h.db.tasks.count()).toBe(0)
})
it('takes the selected list from the phone through the final committed task, with no Google writes', async () => {
  const h = await page(true)
  const entry = { id: 'chosen', title: '買い物' }
  await ready('lists-open')
  expect(top().querySelector('[data-testid="tasks-inbox"]')).toBeNull()
  await click(byId('lists-open'))
  send
    .mockResolvedValueOnce(response(token))
    .mockResolvedValueOnce(response({ kind: 'tasks#taskLists', items: [{ ...entry, id: 'other' }, entry] }))
    .mockResolvedValueOnce(response(entry))
    .mockResolvedValueOnce(response({ kind: 'tasks#tasks', items: [{ ...task, notes: 'private note' }] }))
  await click(byId('lists-load'))
  await ready('list-2')
  await click(byId('list-2'))
  await ready('tasks-inbox')
  await click(byId('tasks-inbox'))
  expect(send).toHaveBeenCalledTimes(3)
  await click(byId('tasks-load'))
  await ready('task-incoming-0')
  await click(byId('task-incoming-0'))
  await ready('tasks-apply')
  expect(top().textContent).not.toContain('private note')
  expect(await h.db.tasks.count()).toBe(0)
  await apply(task)
  expect(send.mock.calls.slice(1).map(([url, init]) => [new URL(String(url)).pathname, init?.method ?? 'GET'])).toEqual(
    [
      ['/tasks/v1/users/@me/lists', 'GET'],
      ['/tasks/v1/users/@me/lists/chosen', 'GET'],
      ['/tasks/v1/lists/chosen/tasks', 'GET'],
      ['/tasks/v1/lists/chosen/tasks/one', 'GET'],
    ],
  )
  const selected = await h.db.taskSelections.get('google')
  const rows = await h.db.tasks.toArray()
  const links = await h.db.taskLinks.toArray()
  expect(selected?.list).toBe('chosen')
  expect(rows).toMatchObject([{ title: task.title, status: 'open', due: '2028-02-29' }])
  expect(links).toMatchObject([{ generation: selected?.generation, remote: task.id, local: rows[0]?.id }])
  const saved = JSON.stringify({ selected, rows, links })
  for (const value of ['private note', entry.title, token.access, envelope]) expect(saved).not.toContain(value)
})
it('drops a denied bearer during approval without retrying before the user requests a fresh list', async () => {
  const h = await preview()
  send.mockResolvedValueOnce(new Response('raw', { status: 401 }))
  await click(byId('tasks-apply'))
  await ready('tasks-load')
  expect(send).toHaveBeenCalledTimes(3)
  expect(top().textContent).not.toContain('raw')
  expect(await h.db.tasks.count()).toBe(0)
  send
    .mockResolvedValueOnce(response({ ...token, access: 'replacement-access' }))
    .mockResolvedValueOnce(response({ kind: 'tasks#tasks', items: [] }))
  await click(byId('tasks-load'))
  await ready('tasks-load')
  expect(send.mock.calls[3]?.[0]).toBe(origin + '/refresh')
  expect(send.mock.calls[4]?.[1]?.headers).toEqual({ Authorization: 'Bearer replacement-access' })
})
it.each(['conflict', 'upload', 'pending'])('distinguishes %s without offering a destructive action', async (reason) => {
  const h = await preview()
  await apply(task)
  const local = (await h.db.tasks.toArray())[0]!
  if (reason === 'pending')
    await h.db.taskLinks.update(local.id, { write: { id: crypto.randomUUID(), revision: 1, result: 'deleted' } })
  else await h.db.tasks.update(local.id, { title: '端末の変更', revision: 2 })
  const remote = reason === 'conflict' ? { ...task, title: '先方の変更', etag: '"new"' } : task
  send.mockResolvedValueOnce(response({ kind: 'tasks#tasks', items: [remote] }))
  await click(byId('tasks-load'))
  await ready('task-incoming-0')
  await click(byId('task-incoming-0'))
  await vi.waitFor(() =>
    expect(top().textContent).toContain(
      reason === 'conflict' ? '変更が競合' : reason === 'upload' ? '送信が必要' : '送信結果が未確認',
    ),
  )
  if (reason === 'conflict') {
    expect(top().textContent).toContain('端末の変更')
    expect(top().textContent).toContain('先方の変更')
  }
  expect(top().querySelector('[data-testid="tasks-apply"]')).toBeNull()
})
it('shows local-only details before removing an otherwise indistinguishable task', async () => {
  const h = await preview()
  await apply(task)
  const local = (await h.db.tasks.toArray())[0]!
  await h.db.tasks.update(local.id, { category: '仕事', urgent: true, revision: 2 })
  await view(task)
  await apply(task)
  await view({ kind: task.kind, id: task.id, deleted: true, etag: '"gone"' })
  expect(top().textContent).toContain('仕事')
  expect(top().textContent).toContain('緊急')
  expect(top().textContent).toContain('登録日時')
})
it('continues an existing cursor with a renewed grant', async () => {
  const h = await page(true)
  await h.db.taskSelections.put({
    service: 'google',
    list: 'work',
    account: record.generation,
    generation: crypto.randomUUID(),
    importStamp: crypto.randomUUID(),
  })
  await ready('tasks-inbox')
  await click(byId('tasks-inbox'))
  send
    .mockResolvedValueOnce(response(token))
    .mockResolvedValueOnce(response({ kind: 'tasks#tasks', nextPageToken: 'cursor' }))
  await click(byId('tasks-load'))
  await ready('tasks-load')
  googleTasksClient(h.env.store).rejectAccess()
  send
    .mockResolvedValueOnce(response({ ...token, access: 'renewed' }))
    .mockResolvedValueOnce(response({ kind: 'tasks#tasks', items: [task] }))
  await click(
    Array.from(top().querySelectorAll('ion-button')).find((b) => b.textContent === '次のページ') as HTMLElement,
  )
  await ready('task-incoming-0')
  expect(String(send.mock.calls[3]?.[0])).toContain('pageToken=cursor')
  expect(send.mock.calls[3]?.[1]?.headers).toEqual({ Authorization: 'Bearer renewed' })
})
