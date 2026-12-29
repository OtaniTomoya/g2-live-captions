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
  'edited',
  'replaced',
  'during',
  'closed',
  'revoked',
  'reselected',
  'conflict',
  'merge',
  'incoming',
  'parent',
  'absent',
])('keeps reviewed comparisons current on %s', async (reason) => {
  const { db, send, respond } = await preview()
  respond(task)
  await click(byId('tasks-apply'))
  await vi.waitFor(() => expect(top().textContent).toContain('端末に反映しました'))
  const [link] = await db.taskLinks.toArray()
  await click(byText('閉じる', 'ion-button'))
  if (reason === 'merge' || reason === 'conflict')
    await db.tasks.update(link!.local, { revision: 2, title: '端末変更' })
  await ready('tasks-compare')
  await click(byId('tasks-compare'))
  await ready('check-linked-0')
  expect(send).toHaveBeenCalledTimes(6)
  send.mockResolvedValueOnce(Response.json(project))
  respond({
    ...task,
    content: reason === 'merge' ? task.content : '外部変更',
    deadline: null,
    parent_id: reason === 'incoming' ? null : reason === 'absent' ? undefined : 'parent',
    section_id: null,
  })
  send.mockImplementationOnce(async () => {
    if (reason === 'during') await db.tasks.update(link!.local, { revision: 2, title: '変更' })
    return Response.json(project)
  })
  await click(byId('check-linked-0'))
  if (reason === 'during') await vi.waitFor(() => expect(top().textContent).toContain('比較できません'))
  else {
    await vi.waitFor(() => expect(top().textContent).toContain('前回の照合内容'))
    expect(top().textContent).toContain(
      reason === 'incoming' ? '親タスクなし' : reason === 'absent' ? '親タスク不明' : '親タスクあり',
    )
    expect(top().textContent).toContain('セクションなし')
    expect(top().textContent).not.toContain('非公開の説明')
    if (reason === 'edited') await db.tasks.update(link!.local, { revision: 2, title: '変更' })
    if (reason === 'replaced') await db.taskLinks.update(link!.local, { stamp: crypto.randomUUID() })
    if (reason === 'revoked') await db.todoistEpoch.put({ id: 'current', revision: null })
    if (reason === 'reselected')
      await db.taskSelections.update('todoist', { generation: crypto.randomUUID(), list: 'other' })
    if (reason === 'closed') window.dispatchEvent(new Event('pagehide'))
    if (reason === 'conflict') expect(top().textContent).toContain('変更が競合しています')
    if (reason === 'merge') {
      const text = top().textContent!.replace(/\s+/gu, '')
      expect(text).toContain(
        '前回の照合内容**返却**未完了期限2028-02-29端末の内容端末変更未完了期限2028-02-29Todoistの内容**返却**未完了期限なし',
      )
      expect(text).toContain('両方の変更をまとめた案端末変更未完了期限なし')
      expect((await db.tasks.get(link!.local))?.due).toBe('2028-02-29')
      expect(await db.taskLinks.get(link!.local)).toEqual(link)
    }
    if (reason === 'parent') {
      expect(top().textContent).toContain('子タスクは取り込めません')
      expect(top().textContent).not.toContain('端末に反映できます')
    }
    if (reason === 'absent') expect(top().textContent).toContain('単独のタスクか確認してください')
    if (reason === 'incoming') expect(top().textContent).toContain('「タスクの取り込み」')
  }
  if (['edited', 'replaced', 'closed', 'during', 'revoked', 'reselected'].includes(reason))
    await vi.waitFor(() => expect(top().textContent).not.toContain('外部変更'))
  expect(send.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true)
})
