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
it('only imports an approved Todoist task after a scoped re-read', async () => {
  const { overlays, db, send, respond } = await preview()
  overlays.confirmAnswers.push(false)
  await click(byId('tasks-apply'))
  await ready('tasks-apply')
  expect(send).toHaveBeenCalledTimes(3)
  expect(await db.tasks.count()).toBe(0)
  respond(task)
  await click(byId('tasks-apply'))
  await vi.waitFor(() => expect(top().textContent).toContain('端末に反映しました'))
  expect(await db.tasks.toArray()).toMatchObject([
    { title: task.content, due: '2028-02-29', status: 'open', imported: true },
  ])
  expect(await db.taskLinks.toArray()).toMatchObject([{ remote: 'one' }])
  expect(send.mock.calls[4]?.[0]).toBe('https://api.todoist.com/api/v1/tasks?project_id=work&limit=100&ids=one')
  expect(
    send.mock.calls.every(
      ([url, init]) => String(url).startsWith('https://api.todoist.com/') && init?.method === 'GET',
    ),
  ).toBe(true)
})
it('does not import after a private field changed', async () => {
  const { respond, db } = await preview()
  respond({ ...task, description: '別の説明' })
  await click(byId('tasks-apply'))
  await vi.waitFor(() => expect(top().textContent).toContain('反映できません'))
  expect(await db.tasks.count()).toBe(0)
})
it.each(['disconnect', 'hide', 'replace'])('stops approval on %s', async (reason) => {
  const { overlays, db, send } = await preview()
  const prompt = vi
    .spyOn(overlays, 'confirm')
    .mockImplementationOnce(
      ({ signal }) => new Promise((resolve) => signal?.addEventListener('abort', () => resolve(true), { once: true })),
    )
  await click(byId('tasks-apply'))
  if (reason === 'hide') window.dispatchEvent(new Event('pagehide'))
  else if (reason === 'disconnect') await db.todoistEpoch.put({ id: 'current', revision: null })
  else await db.taskSelections.update('todoist', { generation: crypto.randomUUID() })
  await vi.waitFor(() => expect(prompt.mock.calls[0]?.[0].signal?.aborted).toBe(true))
  expect(top().textContent).not.toContain(task.content)
  expect(await db.tasks.count()).toBe(0)
  expect(send).toHaveBeenCalledTimes(3)
})

it('updates only the matching binding and refuses a stale local approval', async () => {
  const { respond, db } = await preview()
  respond(task)
  await click(byId('tasks-apply'))
  await vi.waitFor(() => expect(top().textContent).toContain('端末に反映しました'))
  const original = (await db.tasks.toArray())[0]!
  const changed = { ...task, content: '新しい題名' }
  async function choose(item: object) {
    respond(item)
    await ready('tasks-load')
    await click(byId('tasks-load'))
    await ready('task-incoming-0')
    await click(byId('task-incoming-0'))
    await ready('tasks-apply')
    respond(item)
  }
  await choose(changed)
  await click(byId('tasks-apply'))
  await vi.waitFor(() => expect(top().textContent).toContain('端末に反映しました'))
  const updated = (await db.tasks.get(original.id))!
  expect(updated.title).toBe(changed.content)
  await choose(task)
  await db.tasks.update(original.id, { title: '端末の編集', revision: updated.revision + 1 })
  await click(byId('tasks-apply'))
  await vi.waitFor(() => expect(top().textContent).toContain('反映できません'))
  expect(await db.tasks.toArray()).toMatchObject([{ id: original.id, title: '端末の編集' }])
})

it('keeps independent bindings for two remote IDs with identical content', async () => {
  const { respond, db, send } = await preview()
  respond(task)
  await click(byId('tasks-apply'))
  await vi.waitFor(() => expect(top().textContent).toContain('端末に反映しました'))
  const other = { ...task, id: 'two' }
  send
    .mockResolvedValueOnce(Response.json(project))
    .mockResolvedValueOnce(Response.json({ results: [task, other] }))
    .mockResolvedValueOnce(Response.json(project))
  await click(byId('tasks-load'))
  await ready('task-incoming-1')
  await click(byId('task-incoming-1'))
  await ready('tasks-apply')
  expect(top().textContent).toContain('端末に追加')
  respond(other)
  await click(byId('tasks-apply'))
  await vi.waitFor(() => expect(top().textContent).toContain('端末に反映しました'))
  expect((await db.taskLinks.toArray()).map((row) => row.remote).sort()).toEqual(['one', 'two'])
  expect((await db.tasks.toArray()).map((row) => row.title)).toEqual([task.content, task.content])
  expect(send.mock.calls.at(-2)?.[0]).toContain('ids=two')
})

it('discards a late task response when disconnected during the confirmation fetch', async () => {
  const { db, send } = await preview()
  let release!: (response: Response) => void
  const result = new Promise<Response>((resolve) => {
    release = resolve
  })
  send.mockResolvedValueOnce(Response.json(project)).mockReturnValueOnce(result)
  await click(byId('tasks-apply'))
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(5))
  const request = send.mock.calls[4]?.[1]?.signal
  await db.todoistEpoch.put({ id: 'current', revision: null })
  await vi.waitFor(() => expect(request?.aborted).toBe(true))
  release(Response.json({ results: [task] }))
  await settle()
  expect(top().textContent).not.toContain(task.content)
  expect(send).toHaveBeenCalledTimes(5)
  expect(await db.tasks.count()).toBe(0)
  expect(await db.taskLinks.count()).toBe(0)
})

import { reviewImport } from '../src/task-import'
import { TaskExpired } from '../src/tasks'
import { todoistObservation } from '../src/todoist-observation'
import { todoistItems } from '../src/todoist-projects'

it.each(['service', 'account', 'list', 'generation'])(
  'rejects a mismatched reader %s before re-reading the task',
  async (field) => {
    const { db, store, send } = await preview()
    const settings = store.get().settings
    const selection = (await db.taskSelections.get('todoist'))!
    const source = {
      settings,
      account,
      token: record.apiKey,
      signal: new AbortController().signal,
      current: () => true,
      verifyTodoist: async () => true,
    }
    const owner = { db, settings, active: () => true, verified: async () => true }
    const reader = todoistItems(source, selection, () => db.taskSelections.get('todoist'))
    const item = (await todoistObservation(task, project.id, settings))!
    const wrong = { ...selection, [field]: field === 'service' ? 'google' : crypto.randomUUID() }
    await expect(reviewImport(owner, wrong, item, reader)).rejects.toThrow(TaskExpired)
    expect(send).toHaveBeenCalledTimes(3)
    expect(await db.tasks.count()).toBe(0)
  },
)

it('rejects revocation after the external check and before the write transaction', async () => {
  const { db, store, send, respond } = await preview()
  const settings = store.get().settings
  const selection = (await db.taskSelections.get('todoist'))!
  const source = {
    settings,
    account,
    token: record.apiKey,
    signal: new AbortController().signal,
    current: () => true,
    verifyTodoist: async () => true,
  }
  const verified = vi
    .fn(async () => true)
    .mockResolvedValueOnce(true)
    .mockImplementationOnce(async () => {
      await db.todoistEpoch.put({ id: 'current', revision: null })
      return true
    })
  const reader = todoistItems(source, selection, () => db.taskSelections.get('todoist'))
  const item = (await todoistObservation(task, project.id, settings))!
  const action = await reviewImport({ db, settings, active: () => true, verified }, selection, item, reader)
  respond(task)
  await expect(action!.apply!()).rejects.toThrow(TaskExpired)
  expect(send).toHaveBeenCalledTimes(6)
  expect(await db.tasks.count()).toBe(0)
  expect(await db.taskLinks.count()).toBe(0)
})

it.each([true, false])(
  'shows conflict or local changes without offering an overwrite, conflict=%s',
  async (conflict) => {
    const { db, respond } = await preview()
    respond(task)
    await click(byId('tasks-apply'))
    await vi.waitFor(() => expect(top().textContent).toContain('端末に反映しました'))
    const [row] = await db.tasks.toArray()
    await db.tasks.update(row!.id, { title: '端末で編集', revision: row!.revision + 1 })
    const remote = conflict ? { ...task, content: '外部で編集' } : task
    respond(remote)
    await click(byId('tasks-load'))
    await ready('task-incoming-0')
    await click(byId('task-incoming-0'))
    await vi.waitFor(() =>
      expect(top().textContent).toContain(conflict ? '変更が競合しています' : '端末からの送信が必要です'),
    )
    expect(top().textContent).toContain('端末で編集')
    expect(top().textContent).toContain(remote.content)
    expect(top().textContent).not.toContain('連携済みのタスク')
    expect(top().querySelector('[data-testid="tasks-apply"]')).toBeNull()
    expect((await db.tasks.get(row!.id))?.title).toBe('端末で編集')
  },
)
it('continues past an unsupported page and verifies the selected task on the second page', async () => {
  const { db, send, respond } = await preview()
  await click(byText('一覧に戻る', 'ion-button'))
  send
    .mockResolvedValueOnce(Response.json(project))
    .mockResolvedValueOnce(Response.json({ results: [{ ...task, due: { is_recurring: true } }], next_cursor: 'page2' }))
    .mockResolvedValueOnce(Response.json(project))
  await click(byId('tasks-load'))
  await vi.waitFor(() => expect(top().textContent).toContain('このページの表示は0件、対象外は1件です。'))
  expect(top().textContent).not.toContain(task.content)
  const second = { ...task, id: 'another', content: '次の項目' }
  respond(second)
  await click(byText('次のページ', 'ion-button'))
  await ready('task-incoming-0')
  expect(send.mock.calls.at(-2)?.[0]).toBe(
    'https://api.todoist.com/api/v1/tasks?project_id=work&limit=100&cursor=page2',
  )
  await click(byId('task-incoming-0'))
  await ready('tasks-apply')
  respond(second)
  await click(byId('tasks-apply'))
  await vi.waitFor(() => expect(top().textContent).toContain('端末に反映しました'))
  expect(await db.taskLinks.toArray()).toMatchObject([{ remote: 'another' }])
  expect(await db.tasks.toArray()).toMatchObject([{ title: second.content }])
})

it.each([true, false])('counts both visible and excluded rows even at zero, mixed=%s', async (mixed) => {
  const { send } = await preview()
  await click(byText('一覧に戻る', 'ion-button'))
  expect(top().textContent).toContain('このページの表示は1件、対象外は0件です。')
  const results = [task, { ...task, id: 'two', checked: mixed }]
  send
    .mockResolvedValueOnce(Response.json(project))
    .mockResolvedValueOnce(Response.json({ results }))
    .mockResolvedValueOnce(Response.json(project))
  await click(byId('tasks-load'))
  await vi.waitFor(() =>
    expect(top().textContent).toContain(
      mixed ? 'このページの表示は1件、対象外は1件です。' : 'このページの表示は2件、対象外は0件です。',
    ),
  )
})
