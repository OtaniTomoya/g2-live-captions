// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { $, click, configured, disabled, harness, settle, top } from './helpers/ui'

const account = crypto.randomUUID()
const record = { generation: account, apiKey: 'a'.repeat(40) }
const entry = {
  id: 'one',
  name: '仕事',
  is_shared: false,
  inbox_project: false,
  is_archived: false,
  is_deleted: false,
  is_frozen: false,
  access: null,
  role: 'READ_WRITE',
}
const byId = (id: string) => $('[data-testid="' + id + '"]')
const ready = async (id: string) => vi.waitFor(() => expect(disabled(byId(id))).toBe(false))
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
async function open() {
  const h = await harness(configured({ todoist: record }))
  const send = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', send)
  await h.db.todoistEpoch.put({ id: 'current', revision: account })
  h.env.nav.selectTab('settings')
  await settle()
  await click(byId('nav-todoist'))
  await ready('lists-open')
  await click(byId('lists-open'))
  expect(send).not.toHaveBeenCalled()
  return { ...h, send }
}
it('skips shared projects, distinguishes identical names and clears offline', async () => {
  const { db, send, overlays } = await open()
  send
    .mockResolvedValueOnce(
      Response.json({
        results: [entry, { ...entry, id: 'shared', is_shared: true, name: '共有名' }],
        next_cursor: 'page2',
      }),
    )
    .mockResolvedValueOnce(Response.json({ results: [{ ...entry, id: 'two' }] }))
    .mockResolvedValueOnce(Response.json({ ...entry, id: 'two' }))
  await click(byId('lists-load'))
  await ready('lists-next')
  expect(top().textContent).not.toContain('共有名')
  expect(top().textContent).toContain('1件')
  await click(byId('lists-next'))
  await ready('list-3')
  overlays.confirmAnswers.push(false)
  await click(byId('list-3'))
  expect(send).toHaveBeenCalledTimes(2)
  await click(byId('list-3'))
  await ready('lists-open')
  expect(await db.taskSelections.get('todoist')).toMatchObject({ list: 'two', account })
  expect(await db.taskSelections.get('google')).toBeUndefined()
  expect(top().textContent).not.toContain(entry.name)
  expect(send.mock.calls.map(([url]) => url)).toEqual([
    'https://api.todoist.com/api/v1/projects?limit=100',
    'https://api.todoist.com/api/v1/projects?limit=100&cursor=page2',
    'https://api.todoist.com/api/v1/projects/two',
  ])
  await click(byId('lists-open'))
  await click(byId('lists-clear'))
  await ready('lists-open')
  expect(send).toHaveBeenCalledTimes(3)
  expect(await db.taskSelections.get('todoist')).toBeUndefined()
})
it.each([{ is_shared: true }, { name: '変更' }, { role: 'READ_ONLY' }, { id: 'different' }])(
  'preserves the previous project after %j',
  async (patch) => {
    const { db, send } = await open()
    const initial = {
      service: 'todoist' as const,
      account,
      list: 'old',
      generation: crypto.randomUUID(),
      importStamp: crypto.randomUUID(),
    }
    await db.taskSelections.put(initial)
    await ready('lists-clear')
    send
      .mockResolvedValueOnce(Response.json({ results: [entry] }))
      .mockResolvedValueOnce(Response.json({ ...entry, ...patch }))
    await click(byId('lists-load'))
    await ready('list-1')
    await click(byId('list-1'))
    await vi.waitFor(() => expect(top().textContent).toContain('プロジェクトが変わりました'))
    expect(await db.taskSelections.get('todoist')).toEqual(initial)
    expect(top().textContent).not.toContain(entry.name)
  },
)
it.each(['hide', 'revoke', 'private'])('discards project names and pending confirmation on %s', async (reason) => {
  const { db, send, overlays, store } = await open()
  send.mockResolvedValueOnce(Response.json({ results: [entry] }))
  await click(byId('lists-load'))
  await ready('list-1')
  const prompt = vi
    .spyOn(overlays, 'confirm')
    .mockImplementationOnce(
      ({ signal }) => new Promise((resolve) => signal?.addEventListener('abort', () => resolve(true), { once: true })),
    )
  await click(byId('list-1'))
  if (reason === 'hide') window.dispatchEvent(new Event('pagehide'))
  else if (reason === 'revoke') await db.todoistEpoch.put({ id: 'current', revision: null })
  else await store.update((s) => ({ ...s, privateMode: true }))
  await vi.waitFor(() => expect(prompt.mock.calls[0]?.[0].signal?.aborted).toBe(true))
  expect(top().textContent).not.toContain(entry.name)
  expect(await db.taskSelections.count()).toBe(0)
  expect(send).toHaveBeenCalledOnce()
})

import { commitChoice, reviewChoice } from '../src/task-choice'
import { TaskExpired } from '../src/tasks'

it('checks the approved selection and connection at commit and leaves Google alone', async () => {
  const { db } = await open()
  const active = () => true
  const target = { account, list: 'one' }
  const review = () => reviewChoice(db, account, 'todoist')
  await commitChoice(db, await review(), target, active)
  const approved = await review()
  const pending = { id: crypto.randomUUID(), local: 'task', revision: 1 }
  await db.taskSelections.update('todoist', { pending })
  const current = await review()
  expect(current.unresolved).toBe(1)
  await commitChoice(db, current, target, active)
  for (const next of [null, { account, list: 'two' }]) {
    await expect(commitChoice(db, approved, next, active)).rejects.toThrow(TaskExpired)
  }
  await db.todoistEpoch.put({ id: 'current', revision: null })
  await expect(commitChoice(db, current, null, active)).rejects.toThrow(TaskExpired)
  expect((await db.taskSelections.get('todoist'))?.pending).toEqual(pending)
  expect(await db.taskSelections.get('google')).toBeUndefined()
})

import { SETTINGS_STORAGE_KEY } from '../src/config'

it('keeps the selection when native settings change during offline removal confirmation', async () => {
  const { db, kv, overlays, send } = await open()
  const initial = {
    service: 'todoist' as const,
    account,
    list: 'old',
    generation: crypto.randomUUID(),
    importStamp: crypto.randomUUID(),
  }
  await db.taskSelections.put(initial)
  await ready('lists-clear')
  vi.spyOn(overlays, 'confirm').mockImplementationOnce(async () => {
    await kv.set(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({ ...JSON.parse(kv.data[SETTINGS_STORAGE_KEY]!), privateMode: true }),
    )
    return true
  })
  await click(byId('lists-clear'))
  await vi.waitFor(() => expect(top().textContent).toMatch(/処理できません|選択を解除しました/))
  expect(await db.taskSelections.get('todoist')).toEqual(initial)
  expect(send).not.toHaveBeenCalled()
})
