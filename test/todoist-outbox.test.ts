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
const row = {
  id: 'local',
  revision: 1,
  status: 'open' as const,
  title: task.content,
  category: '仕事' as const,
  urgent: true,
  due: task.deadline.date,
  createdAt: 1,
}
const result = { ...task, parent_id: null, due: null }
async function setup(due: string | null = row.due) {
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
  await h.db.tasks.bulkAdd([
    { ...row, due },
    { ...row, id: 'header', title: '* 見出し' },
    { ...row, id: 'done', status: 'done', title: '送信済み' },
    { ...row, id: 'label', title: '@名札' },
  ])
  h.env.nav.selectTab('settings')
  await settle()
  await click(byId('nav-todoist'))
  await ready('tasks-outbox')
  await click(byId('tasks-outbox'))
  expect(send).not.toHaveBeenCalled()
  send.mockResolvedValueOnce(Response.json(project))
  await click(byId('out-load'))
  await ready('out-row-0')
  expect(top().textContent).not.toMatch(/送信済み|@名札|見出し|Google/)
  expect(top().textContent).toContain(project.name)
  await click(byId('out-row-0'))
  await ready('out-confirm')
  expect(top().textContent).toContain(task.content)
  expect(top().textContent).toContain(due ?? '期限なし')
  function reply(...responses: object[]) {
    for (const r of responses) send.mockResolvedValueOnce(Response.json(r))
  }
  return { ...h, send, reply }
}
it('creates exactly one open task and verifies it in the reviewed private project', async () => {
  const { send, reply, db, overlays } = await setup()
  const confirm = vi.spyOn(overlays, 'confirm')
  reply(project, project, result, project, { results: [result] }, project, project)
  await click(byId('out-confirm'))
  await vi.waitFor(() => expect(top().textContent).toContain('Todoistに作成しました'))
  expect(confirm.mock.calls[0]![0].message).toContain('共有')
  expect(send.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
  const [url, init] = send.mock.calls[3]!
  expect(url).toBe('https://api.todoist.com/api/v1/tasks')
  expect(init).toMatchObject({
    method: 'POST',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    redirect: 'error',
    cache: 'no-store',
    headers: { Authorization: 'Bearer ' + record.apiKey, 'Content-Type': 'application/json' },
  })
  expect(JSON.parse(String(init?.body))).toEqual({ content: task.content, project_id: 'work', deadline_date: row.due })
  expect(await db.taskLinks.get(row.id)).toMatchObject({ remote: task.id })
  expect((await db.taskSelections.get('todoist'))?.pending).toBeUndefined()
})
it.each(['cancel', 'edit', 'shared', 'rename', 'disconnect', 'changed-after-reservation'])(
  'does not dispatch on %s',
  async (reason) => {
    const { send, reply, db, overlays } = await setup()
    if (reason === 'cancel') overlays.confirmAnswers.push(false)
    if (reason === 'edit') await db.tasks.update(row.id, { revision: 2 })
    if (reason === 'disconnect') await db.todoistEpoch.put({ id: 'current', revision: null })
    reply(
      { ...project, is_shared: reason === 'shared', name: reason === 'rename' ? '別名' : project.name },
      { ...project, is_shared: reason === 'changed-after-reservation' },
    )
    if (reason !== 'disconnect') await click(byId('out-confirm'))
    if (reason !== 'cancel' && reason !== 'disconnect')
      await vi.waitFor(() => expect(top().textContent).toContain('確認できませんでした'))
    await settle()
    expect(send.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
    expect(await db.taskLinks.count()).toBe(0)
  },
)
it.each(['recover', 'abandon', 'cancel', 'moved', 'edited', 'child', 'schedule'])(
  'does not replay after an uncertain response, %s',
  async (reason) => {
    const { send, reply, db, overlays } = await setup()
    reply(project, project)
    send.mockRejectedValueOnce(Error('非公開の応答'))
    await click(byId('out-confirm'))
    await vi.waitFor(() => expect(top().textContent).toContain('確認できませんでした'))
    await ready('out-abandon')
    expect(top().textContent).not.toContain('非公開の応答')
    if (reason === 'abandon') {
      await click(byId('out-abandon'))
      await vi.waitFor(() => expect(top().textContent).toContain('記録を解除しました'))
      expect(send).toHaveBeenCalledTimes(4)
    } else {
      reply(project, project, { results: [result, { ...result, id: 'sub', parent_id: 'one' }] }, project)
      await click(byId('out-load'))
      await ready('out-row-0')
      expect(top().querySelector('[data-testid="out-row-1"]')).toBeNull()
      await click(byId('out-row-0'))
      const confirm = vi.spyOn(overlays, 'confirm')
      if (reason === 'cancel') overlays.confirmAnswers.push(false)
      reply(
        project,
        project,
        {
          results: [
            {
              ...result,
              ...(reason === 'child' && { parent_id: 'other' }),
              ...(reason === 'schedule' && { due: task.due }),
              ...(reason === 'moved' && { project_id: 'elsewhere' }),
              ...(reason === 'edited' && { content: '変更' }),
            },
          ],
        },
        project,
        project,
      )
      await click(byId('out-confirm'))
      await vi.waitFor(() => expect(confirm).toHaveBeenCalled())
      expect(confirm.mock.calls[0]![0].message).toContain('繰り返しのない単独')
      if (reason !== 'cancel')
        await vi.waitFor(() =>
          expect(top().textContent).toContain(reason === 'recover' ? '対応付けました' : '確認できませんでした'),
        )
    }
    expect(send.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
    expect(await db.taskLinks.count()).toBe(reason === 'recover' ? 1 : 0)
    expect(!!(await db.taskSelections.get('todoist'))?.pending).toBe(!['recover', 'abandon'].includes(reason))
  },
)
it.each(['wrong-project', 'child', 'deadline', 'changed', 'repeating', 'shared', 'status', 'dropped', 'edit'])(
  'keeps the reservation on uncertain creation %s',
  async (reason) => {
    const { send, reply, db } = await setup()
    reply(project, project)
    send.mockImplementationOnce(async () => {
      if (reason === 'edit') await db.tasks.update(row.id, { revision: 2 })
      return Response.json(
        {
          ...result,
          ...(reason === 'child' && { parent_id: 'two' }),
          ...(reason === 'wrong-project' && { project_id: 'other' }),
          ...(reason === 'deadline' && { deadline: null }),
          ...(reason === 'repeating' && { due: { is_recurring: true } }),
        },
        { status: reason === 'status' ? 201 : 200 },
      )
    })
    reply(
      { ...project, is_shared: reason === 'shared' },
      {
        results:
          reason === 'dropped'
            ? []
            : [{ ...result, ...(reason === 'changed' && { updated_at: '2027-01-01T12:00:00Z' }) }],
      },
      project,
      project,
    )
    await click(byId('out-confirm'))
    await vi.waitFor(() => expect(top().textContent).toContain('確認できませんでした'))
    expect(send.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
    expect((await db.taskSelections.get('todoist'))?.pending?.local).toBe(row.id)
    expect(await db.taskLinks.count()).toBe(0)
  },
)
it.each(['pagehide', 'disconnect', 'switch'])(
  'cancels confirmation before dispatch on %s even if the prompt accepts late',
  async (reason) => {
    const { send, db, overlays } = await setup()
    const confirm = vi
      .spyOn(overlays, 'confirm')
      .mockImplementationOnce(
        ({ signal }) =>
          new Promise((resolve) => signal?.addEventListener('abort', () => resolve(true), { once: true })),
      )
    await click(byId('out-confirm'))
    if (reason === 'pagehide') window.dispatchEvent(new Event('pagehide'))
    else if (reason === 'switch') await db.taskSelections.update('todoist', { generation: crypto.randomUUID() })
    else await db.todoistEpoch.put({ id: 'current', revision: null })
    await vi.waitFor(() => expect(confirm.mock.calls[0]?.[0].signal?.aborted).toBe(true))
    expect(send).toHaveBeenCalledTimes(1)
    expect((await db.taskSelections.get('todoist'))?.pending).toBeUndefined()
    expect(top().textContent).not.toContain(task.content)
  },
)
it('retains only one pending attempt on double tap and interruption during POST', async () => {
  const { send, db, overlays, reply } = await setup()
  const confirm = vi.spyOn(overlays, 'confirm')
  reply(project, project)
  let resolve!: (response: Response) => void
  send.mockReturnValueOnce(
    new Promise<Response>((done) => {
      resolve = done
    }),
  )
  const button = byId('out-confirm')
  await Promise.all([click(button), click(button)])
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(4))
  expect(confirm).toHaveBeenCalledTimes(1)
  expect(send.mock.calls[3]?.[1]?.method).toBe('POST')
  const pending = (await db.taskSelections.get('todoist'))?.pending
  expect(pending?.local).toBe(row.id)
  window.dispatchEvent(new Event('pagehide'))
  await vi.waitFor(() => expect(send.mock.calls[3]?.[1]?.signal?.aborted).toBe(true))
  resolve(Response.json(result))
  await settle()
  expect(await db.taskLinks.count()).toBe(0)
  expect((await db.taskSelections.get('todoist'))?.pending).toEqual(pending)
  expect(send).toHaveBeenCalledTimes(4)
  expect(top().textContent).not.toContain(task.content)
})
it('omits both deadline and scheduling fields when sending a task with no deadline', async () => {
  const { send, reply, db } = await setup(null)
  const plain = { ...result, deadline: null }
  reply(project, project, plain, project, { results: [plain] }, project, project)
  await click(byId('out-confirm'))
  await vi.waitFor(() => expect(top().textContent).toContain('Todoistに作成しました'))
  expect(JSON.parse(String(send.mock.calls[3]?.[1]?.body))).toEqual({ content: row.title, project_id: project.id })
  expect(await db.taskLinks.get(row.id)).toMatchObject({ remote: task.id, baseline: { due: null, done: false } })
})
it('reopens pending delivery offline and verifies the explicitly chosen second page without replay', async () => {
  const { send, reply, db } = await setup()
  reply(project, project)
  send.mockRejectedValueOnce(Error('lost'))
  await click(byId('out-confirm'))
  await vi.waitFor(() => expect(top().textContent).toContain('確認できませんでした'))
  await ready('out-abandon')
  await click(byText('閉じる', 'ion-button'))
  await ready('tasks-outbox')
  expect(byId('tasks-outbox').textContent).toContain('未確認')
  await click(byId('tasks-outbox'))
  await ready('out-abandon')
  await vi.waitFor(() => expect(top().textContent).toContain(task.content))
  expect(send).toHaveBeenCalledTimes(4)
  const second = { ...result, id: 'second' }
  reply(project, project, { results: [result], next_cursor: 'next' }, project)
  await click(byId('out-load'))
  await ready('out-next')
  reply(project, project, { results: [second] }, project)
  await click(byId('out-next'))
  await ready('out-row-0')
  expect(byId('out-row-0').textContent).toContain('候補 2')
  await click(byId('out-row-0'))
  await ready('out-confirm')
  reply(project, project, { results: [second] }, project, project)
  await click(byId('out-confirm'))
  await vi.waitFor(() => expect(top().textContent).toContain('対応付けました'))
  expect(await db.taskLinks.get(row.id)).toMatchObject({ remote: 'second' })
  expect(send.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
})

it('explains exclusions without displaying rejected task text even with no eligible rows', async () => {
  const { db, reply } = await setup()
  await db.tasks.update(row.id, { title: '長'.repeat(1025) })
  await db.tasks.add({ ...row, id: 'unsafe', title: '表示禁止' + record.apiKey })
  await db.tasks.add({ ...row, id: 'year', due: '0000-02-29' })
  reply(project)
  await click(byId('out-load'))
  await vi.waitFor(() => expect(top().textContent).toContain('送信できるタスクがありません'))
  expect(top().textContent).toContain('件名が長すぎるもの1件')
  expect(top().textContent).toContain('特殊な書式2件')
  expect(top().textContent).toContain('安全に送信できない件名や期限2件')
  expect(top().textContent).not.toContain(record.apiKey)
  expect(top().textContent).not.toMatch(/表示禁止|長長長|見出し|名札/)
})
