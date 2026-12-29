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
async function preview(edit = true, external = task) {
  const h = await page(true)
  await h.db.taskSelections.put({
    service: 'google',
    list: 'work',
    account: record.generation,
    generation: crypto.randomUUID(),
    importStamp: crypto.randomUUID(),
  })
  await h.db.tasks.add({
    id: 'local',
    title: task.title,
    revision: 1,
    due: '2028-02-29',
    status: 'open',
    urgent: false,
    category: '家庭',
    createdAt: 1,
  })
  const saved = await h.db.taskSelections.get('google')
  const item = await googleTaskObservation(task, h.store.get().settings, token.access)
  if (!saved || !item || item.value === 'deleted') throw Error()
  await h.db.taskLinks.add({
    local: 'local',
    remote: item.remote,
    generation: saved.generation,
    stamp: crypto.randomUUID(),
    version: item.version,
    revision: 1,
    baseline: item.value,
  })
  if (edit) await h.db.tasks.update('local', { title: '図書館で返却', revision: 2 })
  await ready('tasks-linked')
  await click(byId('tasks-linked'))
  await ready('linked-read-0')
  expect(send).not.toHaveBeenCalled()
  send
    .mockResolvedValueOnce(response(token))
    .mockResolvedValueOnce(response(list))
    .mockResolvedValueOnce(response(external))
  await click(byId('linked-read-0'))
  await vi.waitFor(() => expect(top().textContent).toContain(list.title))
  return h
}

import { googleTaskObservation } from '../src/google-task-observation'

const list = { id: 'work', title: '読書' }
const updated = { ...task, title: '図書館で返却', etag: '"v2"' }
const hierarchy = { kind: 'tasks#tasks', items: [{ id: 'one' }] }
it('requires confirmation for the reviewed PATCH', async () => {
  const h = await preview()
  await ready('linked-update')
  expect(top().textContent).toContain('Googleの変更後')
  h.overlays.confirmAnswers.push(false)
  await click(byId('linked-update'))
  await ready('linked-update')
  expect(h.overlays.confirmMessages.at(-1)).toContain('繰り返しのない単独のタスク')
  expect(send).toHaveBeenCalledTimes(3)
  send
    .mockResolvedValueOnce(response(list))
    .mockResolvedValueOnce(response(task))
    .mockResolvedValueOnce(response(updated))
    .mockResolvedValueOnce(response(updated))
  await click(byId('linked-update'))
  await vi.waitFor(() => expect(top().textContent).toContain('変更を反映しました'))
  expect(send.mock.calls[5]?.[1]?.method).toBe('PATCH')
  expect((await h.db.taskLinks.get('local'))?.baseline.title).toBe(updated.title)
})
it('only offers deletion for an unchanged pair and honors cancellation', async () => {
  const h = await preview(false)
  await ready('linked-delete')
  h.overlays.confirmAnswers.push(false)
  await click(byId('linked-delete'))
  await ready('linked-delete')
  expect(send).toHaveBeenCalledTimes(3)
  send
    .mockResolvedValueOnce(response(list))
    .mockResolvedValueOnce(response(hierarchy))
    .mockResolvedValueOnce(response(task))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  await click(byId('linked-delete'))
  await vi.waitFor(() => expect(top().textContent).toContain('両方から削除しました'))
  expect(await h.db.tasks.count()).toBe(0)
})
it('offers neither update nor deletion when there is a conflict', async () => {
  await preview(true, { ...task, title: '別の変更', etag: '"v3"' })
  expect(top().textContent).toContain('変更が競合')
  expect(top().querySelector('[data-testid="linked-delete"]')).toBeNull()
  expect(top().querySelector('[data-testid="linked-update"]')).toBeNull()
})
it('hides a stale preview on edits', async () => {
  const h = await preview()
  await h.db.tasks.update('local', { revision: 3, title: '別の変更' })
  await vi.waitFor(() => expect(top().querySelector('[data-testid="linked-update"]')).toBeNull())
  expect(top().textContent).not.toContain(task.title)
})
it.each([true, false])('handles an uncertain deletion without replay (abandon %s)', async (abandon) => {
  const h = await preview(false)
  send
    .mockResolvedValueOnce(response(list))
    .mockResolvedValueOnce(response(hierarchy))
    .mockResolvedValueOnce(response(task))
    .mockRejectedValueOnce(Error())
  await click(byId('linked-delete'))
  await ready('linked-abandon-0')
  send.mockClear()
  if (abandon) {
    await click(byId('linked-abandon-0'))
    await ready('linked-read-0')
    expect(send).not.toHaveBeenCalled()
    expect(await h.db.tasks.count()).toBe(1)
  } else {
    send.mockResolvedValueOnce(response(list)).mockResolvedValueOnce(response({ ...task, deleted: true }))
    await click(byId('linked-recover-0'))
    await vi.waitFor(() => expect(top().textContent).toContain('結果を確認して反映しました'))
    expect(send.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET'])
    expect(await h.db.tasks.count()).toBe(0)
  }
})
it('requires a new explicit read after leaving and reopening the panel with an unconfirmed edit', async () => {
  const h = await preview()
  send
    .mockResolvedValueOnce(response(list))
    .mockResolvedValueOnce(response(task))
    .mockRejectedValueOnce(Error('offline'))
  await click(byId('linked-update'))
  await ready('linked-recover-0')
  send.mockClear()
  window.dispatchEvent(new Event('pagehide'))
  await settle()
  window.dispatchEvent(new Event('pageshow'))
  await ready('tasks-linked')
  await click(byId('tasks-linked'))
  await ready('linked-recover-0')
  expect(top().textContent).toContain('結果が未確認')
  expect(top().textContent).toContain(updated.title)
  expect(send).not.toHaveBeenCalled()
  h.overlays.confirmAnswers.push(false)
  await click(byId('linked-recover-0'))
  await ready('linked-recover-0')
  expect(send).not.toHaveBeenCalled()
  expect((await h.db.taskLinks.get('local'))?.write).toBeDefined()
})
it.each([true, false])('explains why later local edits prevent recovery (delete %s)', async (deleting) => {
  const h = await preview(!deleting)
  send.mockResolvedValueOnce(response(list))
  if (deleting) send.mockResolvedValueOnce(response(hierarchy))
  send.mockResolvedValueOnce(response(task)).mockRejectedValueOnce(Error('interrupted'))
  await click(byId(deleting ? 'linked-delete' : 'linked-update'))
  await ready('linked-recover-0')
  send.mockClear()
  await h.db.tasks.update('local', { revision: 3, category: '仕事' })
  await vi.waitFor(() => expect(top().textContent).toContain('送信後に端末で編集'))
  expect(top().querySelector('[data-testid="linked-recover-0"]')).toBeNull()
  await click(byId('linked-abandon-0'))
  await ready('linked-read-0')
  expect(send).not.toHaveBeenCalled()
  expect((await h.db.tasks.get('local'))?.category).toBe('仕事')
  expect((await h.db.taskLinks.get('local'))?.write).toBeUndefined()
})

import { changeTask } from '../src/tasks'

it('guides dismissed items through restoration before another comparison', async () => {
  const h = await preview()
  send
    .mockResolvedValueOnce(response(list))
    .mockResolvedValueOnce(response(task))
    .mockRejectedValueOnce(Error('offline'))
  await click(byId('linked-update'))
  await ready('linked-abandon-0')
  const row = await h.db.tasks.get('local')
  if (!row) throw Error()
  await changeTask(h.db, row, 'dismiss', () => true)
  await vi.waitFor(() => expect(top().textContent).toContain('「復元」'))
  await click(byId('linked-abandon-0'))
  await vi.waitFor(() => expect(top().textContent).toContain('未確認の記録を解除しました'))
  expect(top().textContent).toContain('「復元」')
  expect(top().querySelector('[data-testid="linked-read-0"]')).toBeNull()
  const dismissed = await h.db.tasks.get('local')
  if (!dismissed) throw Error()
  await changeTask(h.db, dismissed, 'restore', () => true)
  await ready('linked-read-0')
  send.mockResolvedValueOnce(response(list)).mockResolvedValueOnce(response(task))
  await click(byId('linked-read-0'))
  await ready('linked-update')
  expect(top().textContent).not.toContain('「復元」')
})
