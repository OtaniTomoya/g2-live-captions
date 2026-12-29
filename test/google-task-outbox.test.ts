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
async function preview() {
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
  await ready('tasks-outbox')
  await click(byId('tasks-outbox'))
  expect(send).not.toHaveBeenCalled()
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(response(list))
  await click(byId('out-load'))
  await ready('out-row-0')
  await click(byId('out-row-0'))
  await ready('out-confirm')
  expect(top().textContent).toContain(list.title)
  expect(top().textContent).toContain(task.title)
  expect(top().textContent).toContain('2028-02-29')
  return h
}
const list = { id: 'work', title: '提出するもの' }
const remote = { ...task, due: undefined }
it('confirms an individual task before POST and verifies it', async () => {
  const h = await preview()
  h.overlays.confirmAnswers.push(false)
  await click(byId('out-confirm'))
  await ready('out-confirm')
  expect(send).toHaveBeenCalledTimes(2)
  send
    .mockResolvedValueOnce(response(list))
    .mockResolvedValueOnce(response(remote))
    .mockResolvedValueOnce(response(remote))
  await click(byId('out-confirm'))
  await vi.waitFor(() => expect(top().textContent).toContain('Googleに作成しました'))
  expect(await h.db.taskLinks.count()).toBe(1)
  expect(send.mock.calls[3]?.[1]?.method).toBe('POST')
})
it('blocks creation after the destination is renamed', async () => {
  const h = await preview()
  send.mockResolvedValueOnce(response({ ...list, title: '別の名前' }))
  await click(byId('out-confirm'))
  await vi.waitFor(() => expect(top().textContent).toContain('処理を確認できません'))
  expect(send).toHaveBeenCalledTimes(3)
  expect((await h.db.taskSelections.get('google'))?.pending).toBeUndefined()
})
async function uncertain() {
  const h = await preview()
  send.mockResolvedValueOnce(response(list)).mockRejectedValueOnce(Error('offline'))
  await click(byId('out-confirm'))
  await ready('out-abandon')
  return h
}
it('recovers after interrupted creation without replay', async () => {
  const h = await uncertain()
  send
    .mockResolvedValueOnce(response(list))
    .mockResolvedValueOnce(response({ kind: 'tasks#tasks', items: [task], nextPageToken: 'next' }))
  await click(byId('out-load'))
  await ready('out-next')
  expect(top().textContent).toContain('一致する候補はありません')
  send
    .mockResolvedValueOnce(response(list))
    .mockResolvedValueOnce(response({ kind: 'tasks#tasks', items: [{ ...remote, id: 'other' }] }))
  await click(byId('out-next'))
  await ready('out-row-0')
  await click(byId('out-row-0'))
  const requests = send.mock.calls.length
  const pending = (await h.db.taskSelections.get('google'))?.pending
  expect(pending).toBeDefined()
  h.overlays.confirmAnswers.push(false)
  await click(byId('out-confirm'))
  await ready('out-confirm')
  expect(h.overlays.confirmMessages.at(-1)).toContain('繰り返しのない単独のタスク')
  expect(send).toHaveBeenCalledTimes(requests)
  expect(await h.db.taskLinks.count()).toBe(0)
  expect((await h.db.taskSelections.get('google'))?.pending).toEqual(pending)
  send.mockResolvedValueOnce(response(list)).mockResolvedValueOnce(response({ ...remote, id: 'other' }))
  await click(byId('out-confirm'))
  await vi.waitFor(() => expect(top().textContent).toContain('対応付けました'))
  expect((await h.db.taskLinks.get('local'))?.remote).toBe('other')
  expect(
    send.mock.calls.filter(([url, init]) => String(url).includes('tasks.googleapis.com') && init?.method === 'POST'),
  ).toHaveLength(1)
})
it('abandons locally with confirmation even after deleting the local task', async () => {
  const h = await uncertain()
  await h.db.tasks.delete('local')
  send.mockClear()
  h.overlays.confirmAnswers.push(false)
  await click(byId('out-abandon'))
  await ready('out-abandon')
  expect((await h.db.taskSelections.get('google'))?.pending).toBeDefined()
  await click(byId('out-abandon'))
  await vi.waitFor(() => expect(top().textContent).toContain('記録を解除しました'))
  expect(send).not.toHaveBeenCalled()
  expect((await h.db.taskSelections.get('google'))?.pending).toBeUndefined()
})
it('identifies the local attempt offline and counts unreadable Google results', async () => {
  const h = await uncertain()
  await vi.waitFor(() => expect(top().textContent).toContain('端末のみ　家庭'))
  expect(top().textContent).toContain(task.title)
  expect(top().textContent).toContain('2028-02-29')
  send
    .mockResolvedValueOnce(response(list))
    .mockResolvedValueOnce(response({ kind: 'tasks#tasks', items: [{ ...remote, etag: undefined }] }))
  await click(byId('out-load'))
  await ready('out-load')
  expect(top().textContent).toContain('読み取れない項目が1件')
  expect(top().textContent).toContain('端末のみ　家庭')
  expect((await h.db.taskSelections.get('google'))?.pending).toBeDefined()
})
it.each(['delete', 'edit'])('discards a match on local %s during recovery', async (change) => {
  const h = await uncertain()
  send.mockResolvedValueOnce(response(list)).mockImplementationOnce(async () => {
    if (change === 'delete') await h.db.tasks.delete('local')
    else await h.db.tasks.update('local', { title: '別の題名', revision: 2 })
    return response({ kind: 'tasks#tasks', items: [remote] })
  })
  await click(byId('out-load'))
  await ready('out-load')
  await vi.waitFor(() => expect(top().textContent).toContain('端末のタスクが変更'))
  expect(top().textContent).not.toContain(task.title)
  expect(top().querySelector('[data-testid="out-row-0"]')).toBeNull()
})
