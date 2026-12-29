// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { SETTINGS_STORAGE_KEY } from '../src/config'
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
  'ok',
  'limit',
  'long',
  'child',
  'unknown',
  'cancel',
  'background',
  'done',
  'changed',
  'lost',
  'reconcile',
  'abandon',
  'confirm',
  'deadline',
  'again',
  'private',
  'replace',
  'duringRead',
  'afterSend',
])('requires explicit exclusive operation before any edit %s', async (reason) => {
  const { db, send, respond, overlays, kv } = await preview()
  const changeSettings = () =>
    kv.set(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...JSON.parse(kv.data[SETTINGS_STORAGE_KEY]!),
        ...(reason === 'private'
          ? { privateMode: true }
          : { todoist: { generation: crypto.randomUUID(), apiKey: 'b'.repeat(40) } }),
      }),
    )
  respond(task)
  await click(byId('tasks-apply'))
  await vi.waitFor(() => expect(top().textContent).toContain('端末に反映しました'))
  const title = reason === 'limit' ? 'あ'.repeat(1024) : reason === 'long' ? 'あ'.repeat(1025) : '変更'
  const [link] = await db.taskLinks.toArray()
  await click(byText('閉じる', 'ion-button'))
  await db.tasks.update(link!.local, {
    revision: 2,
    ...(reason === 'done' ? { status: 'done' as const } : reason === 'deadline' ? { due: null } : { title }),
  })
  await ready('tasks-compare')
  await click(byId('tasks-compare'))
  await ready('check-linked-0')
  let current = {
    ...task,
    ...(['child', 'unknown'].includes(reason) && { deadline: null }),
    parent_id: reason === 'child' ? 'parent' : reason === 'unknown' ? undefined : null,
    section_id: null,
  } as Record<string, unknown>
  let confirmed = false
  let posts = 0
  send.mockImplementation(async (url, init) => {
    if (init?.method === 'POST') {
      posts++
      if (reason === 'afterSend') await changeSettings()
      current = { ...current, ...(reason === 'deadline' ? { deadline: null } : { content: title }) }
      if (['lost', 'reconcile', 'abandon'].includes(reason)) throw Error()
      return Response.json(current)
    }
    if (confirmed && reason === 'duringRead' && String(url).includes('/tasks?')) await changeSettings()
    return Response.json(String(url).includes('/projects/') ? project : { results: [current] })
  })
  await click(byId('check-linked-0'))
  await vi.waitFor(() => expect(top().textContent).toContain('前回の照合内容'))
  if (['long', 'child', 'unknown'].includes(reason)) {
    expect(top().textContent).toContain(reason === 'long' ? '1,024' : '単独のタスク')
    expect(top().querySelector('[data-testid="edit-linked"]')).toBeNull()
    expect(posts).toBe(0)
    return
  }
  if (reason === 'done') {
    expect(top().textContent).toContain('完了・再開は Todoist')
    expect(posts).toBe(0)
    return
  }
  const prompt = vi.spyOn(overlays, 'confirm').mockImplementation(async () => {
    expect(posts).toBe(reason === 'reconcile' || reason === 'abandon' ? prompt.mock.calls.length - 1 : 0)
    confirmed = true
    if (reason === 'private' || reason === 'replace') await changeSettings()
    if (reason === 'background') window.dispatchEvent(new Event('pagehide'))
    if (reason === 'changed') current = { ...current, description: '別の内容' }
    if (reason === 'confirm') await db.tasks.update(link!.local, { revision: 3 })
    return reason !== 'cancel'
  })
  await click(byId('edit-linked'))
  await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))
  expect(prompt.mock.calls[0]![0].confirm).toContain('同時操作なし')
  if (['ok', 'limit', 'deadline', 'again'].includes(reason)) {
    await vi.waitFor(() => expect(top().textContent).toContain('変更結果を確認しました'))
    if (reason === 'again') {
      await db.tasks.update(link!.local, { revision: 3, title: '変更2' })
      await vi.waitFor(() => expect(top().textContent).toContain('変更2'))
      await ready('check-linked-0')
      await click(byId('check-linked-0'))
      await ready('edit-linked')
      prompt.mockResolvedValueOnce(false)
      await click(byId('edit-linked'))
      await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(2))
    }
  } else if (['lost', 'reconcile', 'abandon', 'afterSend'].includes(reason)) {
    await ready('recover-linked')
    if (reason === 'reconcile' || reason === 'abandon') {
      await click(byId(reason === 'reconcile' ? 'recover-linked' : 'abandon-linked'))
      await vi.waitFor(() =>
        expect(top().textContent).toContain(
          reason === 'reconcile' ? '変更結果を確認しました' : '未確認の記録を解除しました',
        ),
      )
    }
  } else if (['changed', 'confirm', 'private', 'replace', 'duringRead'].includes(reason))
    await vi.waitFor(() => expect(top().textContent).toContain('処理を確認できません'))
  await settle()
  if (['private', 'replace', 'duringRead'].includes(reason))
    expect((await db.taskLinks.get(link!.local))?.write).toBeUndefined()
  if (reason === 'afterSend') {
    expect((await db.taskLinks.get(link!.local))?.write).toBeDefined()
    expect(send.mock.calls.at(-1)?.[1]?.method).toBe('POST')
  }
  expect(posts).toBe(
    ['cancel', 'background', 'changed', 'confirm', 'private', 'replace', 'duringRead'].includes(reason) ? 0 : 1,
  )
})
