// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { $, byText, click, configured, disabled, harness, settle, top } from './helpers/ui'

const account = crypto.randomUUID()
const record = { generation: account, apiKey: 'a'.repeat(40) }
const project = {
  id: 'work',
  name: '仕事',
  is_shared: false,
  inbox_project: false,
  is_archived: false,
  is_deleted: false,
  is_frozen: false,
  access: null,
  role: 'READ_WRITE',
}
const task = {
  id: 'one',
  project_id: 'work',
  checked: false,
  is_deleted: false,
  completed_at: null,
  responsible_uid: null,
  content: '**返却**',
  description: '非公開の説明',
  deadline: { date: '2028-02-29' },
  due: { date: '2028-02-15', is_recurring: false },
  updated_at: '2026-12-29T09:10:11Z',
}
const byId = (id: string) => $('[data-testid="' + id + '"]')
const ready = async (id: string) => vi.waitFor(() => expect(disabled(byId(id))).toBe(false))
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
async function preview() {
  const h = await harness(configured({ todoist: record }))
  const send = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', send)
  await h.db.todoistEpoch.put({ id: 'current', revision: account })
  await h.db.taskSelections.put({
    service: 'todoist',
    account,
    list: 'work',
    generation: crypto.randomUUID(),
    importStamp: crypto.randomUUID(),
  })
  h.env.nav.selectTab('settings')
  await settle()
  await click(byId('nav-todoist'))
  await ready('tasks-inbox')
  await click(byId('tasks-inbox'))
  expect(send).not.toHaveBeenCalled()
  function respond(item: object) {
    send
      .mockResolvedValueOnce(Response.json(project))
      .mockResolvedValueOnce(Response.json({ results: [item] }))
      .mockResolvedValueOnce(Response.json(project))
  }
  respond(task)
  await click(byId('tasks-load'))
  await ready('task-incoming-0')
  await click(byId('task-incoming-0'))
  await ready('tasks-apply')
  expect(top().textContent).toContain('**返却**')
  expect(top().textContent).toContain('2028-02-29')
  expect(top().textContent).not.toMatch(/2028-02-15|非公開の説明|Google/)
  return { ...h, send, respond }
}
it.each([
  'approve',
  'cancel',
  'changed',
  'restored',
  'edited',
  'background',
  'private',
  'disconnect',
  'rename',
  'lateRename',
  'legacy',
])('only removes a verified linked local task on %s', async (reason) => {
  const { db, send, respond, overlays } = await preview()
  const date = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-01-01T00:00:00Z'))
  respond(task)
  await click(byId('tasks-apply'))
  await vi.waitFor(() => expect(top().textContent).toContain('端末に反映しました'))
  const [link] = await db.taskLinks.toArray()
  if (reason === 'legacy') await db.taskLinks.update(link!.local, { version: 'a'.repeat(64) })
  await click(byText('閉じる', 'ion-button'))
  await ready('tasks-removal')
  await click(byId('tasks-removal'))
  await ready('check-removal-0')
  expect(send).toHaveBeenCalledTimes(6)
  const reply = (id: number, restored = false, renamed = false) => {
    for (const data of [
      project,
      {
        results: [
          {
            id,
            object_type: 'item',
            object_id: 'one',
            parent_project_id: 'work',
            event_type: 'deleted',
            event_date: '2026-12-30T00:00:00Z',
            extra_data: { content: '非公開の情報' },
          },
        ],
        next_cursor: null,
      },
      reason === 'rename' || renamed ? { ...project, name: '変更後' } : project,
      project,
      { results: restored ? [task] : [], next_cursor: null },
      project,
    ])
      send.mockResolvedValueOnce(Response.json(data))
  }
  send.mockResolvedValueOnce(Response.json(project))
  reply(21)
  await click(byId('check-removal-0'))
  if (reason === 'legacy' || reason === 'rename') {
    await vi.waitFor(() => expect(top().textContent).toContain('削除を確認できません'))
    expect(await db.tasks.count()).toBe(1)
    return
  }
  await ready('remove-local')
  expect(top().textContent).toContain('削除日時')
  expect(top().textContent).toContain('返却')
  expect(top().textContent).not.toContain('非公開の情報')
  const prompt = vi.spyOn(overlays, 'confirm').mockImplementationOnce(async () => {
    if (reason === 'cancel') return false
    if (reason === 'background') window.dispatchEvent(new Event('pagehide'))
    if (reason === 'private') await db.tasks.update(link!.local, { revision: 2, urgent: true })
    if (reason === 'edited') await db.tasks.update(link!.local, { revision: 2, title: '変更後' })
    if (reason === 'disconnect') await db.todoistEpoch.put({ id: 'current', revision: null })
    return true
  })
  reply(reason === 'changed' ? 22 : 21, reason === 'restored', reason === 'lateRename')
  await click(byId('remove-local'))
  await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))
  expect(prompt.mock.calls[0]![0].destructive).toBe(true)
  if (reason === 'approve') await vi.waitFor(() => expect(top().textContent).toContain('端末から削除しました'))
  else if (['changed', 'restored', 'edited', 'private', 'lateRename'].includes(reason))
    await vi.waitFor(() => expect(top().textContent).toContain('削除を確認できません'))
  await settle()
  expect(await db.taskLinks.count()).toBe(reason === 'approve' ? 0 : 1)
  expect(await db.tasks.count()).toBe(reason === 'approve' ? 0 : 1)
  expect(send.mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true)
  date.mockRestore()
})
