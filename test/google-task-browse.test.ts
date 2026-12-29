import { afterEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, newResetId } from '../src/config'
import { googleTaskItems } from '../src/google-task-items'
import { googleDefaultList, googleTaskLists } from '../src/google-task-lists'

const source = {
  token: 'synthetic-access',
  settings: DEFAULT_SETTINGS,
  account: newResetId(),
  current: () => true,
  signal: new AbortController().signal,
}
afterEach(() => {
  vi.unstubAllGlobals()
})
it('gets the concrete default independently of the selected list or locale', async () => {
  const list = { id: 'my-list', title: '買い物' }
  const send = vi.fn().mockResolvedValueOnce(Response.json(list))
  vi.stubGlobal('fetch', send)
  expect(await googleDefaultList(source)).toEqual(list)
  expect(send.mock.calls[0]?.[0]).toBe('https://tasks.googleapis.com/tasks/v1/users/@me/lists/@default')
})
it.each(['⠀', source.token, '\u202e危険'])('does not display unsafe default list %s', async (title) => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ id: 'work', title })))
  expect(await googleDefaultList(source)).toEqual({ error: 'unsafe' })
})
it('keeps only visible open tasks even when the provider ignores query filters', async () => {
  const task = { kind: 'tasks#task', etag: '"version"', status: 'needsAction', title: '返却' }
  const items = [{}, { status: 'completed' }, { hidden: true }, { deleted: true }, { assignmentInfo: {} }].map(
    (row, i) => ({ ...task, id: String(i), ...row }),
  )
  const send = vi.fn().mockResolvedValueOnce(Response.json({ kind: 'tasks#tasks', items }))
  vi.stubGlobal('fetch', send)
  const page = await googleTaskItems(source, 'work', 'open').load()
  if ('error' in page) throw Error()
  expect(page.items.map((item) => item.remote)).toEqual(['0'])
  const query = new URL(send.mock.calls[0]?.[0]).searchParams
  for (const name of ['showCompleted', 'showDeleted', 'showHidden', 'showAssigned'])
    expect(query.get(name)).toBe('false')
  expect(query.get('fields')).not.toContain('notes')
})
it('renews credentials only within the same active browsing session', async () => {
  const list = { id: 'travel', title: '旅行' }
  const send = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ kind: 'tasks#taskLists', items: [list], nextPageToken: 'second' }))
    .mockResolvedValueOnce(Response.json({ kind: 'tasks#taskLists' }))
    .mockResolvedValueOnce(Response.json(list))
  vi.stubGlobal('fetch', send)
  const page = await googleTaskLists(source)()
  if ('error' in page || !page.next) throw Error()
  const renewed = { ...source, token: 'renewed-synthetic' }
  expect(await page.next({ ...renewed, account: newResetId() })).toEqual({ error: 'cancelled' })
  expect(await page.items[0]!.confirm({ ...renewed, signal: new AbortController().signal })).toEqual({
    error: 'cancelled',
  })
  expect(send).toHaveBeenCalledTimes(1)
  expect(await page.next(renewed)).toMatchObject({ items: [] })
  expect(await page.items[0]!.confirm(renewed)).toEqual({ account: source.account, list: 'travel' })
  for (const call of send.mock.calls.slice(1)) expect(call[1].headers.Authorization).toBe('Bearer ' + renewed.token)
})

import { TaskColumns } from '../src/lifecycle/task-columns'

function browse() {
  const first = { id: 'home', title: '自宅' }
  const work = { id: 'work', title: '仕事' }
  const result = (title: string) =>
    Response.json({
      kind: 'tasks#tasks',
      items: [{ id: 'abc', kind: 'tasks#task', etag: '"v"', status: 'needsAction', title }],
    })
  const send = vi
    .fn()
    .mockResolvedValueOnce(Response.json(first))
    .mockResolvedValueOnce(Response.json({ kind: 'tasks#taskLists', items: [work, first] }))
    .mockResolvedValueOnce(result('牛乳'))
  vi.stubGlobal('fetch', send)
  const redraw = vi.fn()
  const close = vi.fn()
  const view = new TaskColumns({ read: async () => source, close, reject: vi.fn() }, redraw)
  return { view, send, result, redraw, close, work }
}
it('isolates columns while switching and opens full titles only for the chosen list', async () => {
  const { view, send, result, redraw, work } = browse()
  await vi.waitFor(() => expect(redraw).toHaveBeenCalledOnce())
  expect(view.frame('').text.trigger).toBe('● 自宅\n　仕事')
  expect(view.frame('').text.main).toContain('牛乳')
  view.input({ kind: 'scrollDown' })
  expect(view.frame('').text.main).not.toContain('牛乳')
  expect(send).toHaveBeenCalledTimes(3)
  send.mockResolvedValueOnce(Response.json(work)).mockResolvedValueOnce(result('報告'.repeat(250)))
  view.input({ kind: 'click' })
  await vi.waitFor(() => expect(redraw).toHaveBeenCalledTimes(2))
  expect(view.frame('重要').text).toMatchObject({ main: expect.stringContaining('報告'), status: '重要' })
  view.input({ kind: 'click' })
  expect(view.frame('').text.trigger).toBeUndefined()
  const start = view.frame('').text.footer
  view.input({ kind: 'scrollDown' })
  expect(view.frame('').text.footer).not.toBe(start)
  expect(view.input({ kind: 'doubleClick' })).toBe(true)
  expect(view.input({ kind: 'doubleClick' })).toBe(true)
  expect(view.input({ kind: 'doubleClick' })).toBe(false)
  view.close()
})
it('ignores a late confirmation after leaving without opening the task page', async () => {
  const { view, send, redraw, work, close } = browse()
  await vi.waitFor(() => expect(redraw).toHaveBeenCalledOnce())
  let finish!: (r: Response) => void
  send.mockReturnValueOnce(
    new Promise<Response>((resolve) => {
      finish = resolve
    }),
  )
  view.input({ kind: 'scrollDown' })
  view.input({ kind: 'click' })
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(4))
  expect(view.input({ kind: 'doubleClick' })).toBe(false)
  view.close()
  expect(close).toHaveBeenCalledOnce()
  finish(Response.json(work))
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(send).toHaveBeenCalledTimes(4)
  expect(redraw).toHaveBeenCalledOnce()
})
it('keeps unsupported rows distinct from empty results and retries a failed page only on tap', async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ id: 'home', title: '自宅' }))
    .mockResolvedValueOnce(Response.json({ kind: 'tasks#taskLists' }))
    .mockResolvedValueOnce(Response.json({ kind: 'tasks#tasks', items: [{ id: 'bad' }], nextPageToken: 'more' }))
    .mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockResolvedValueOnce(Response.json({ kind: 'tasks#tasks' }))
  vi.stubGlobal('fetch', send)
  const redraw = vi.fn()
  const view = new TaskColumns({ read: async () => source, close: vi.fn(), reject: vi.fn() }, redraw)
  await vi.waitFor(() => expect(redraw).toHaveBeenCalledOnce())
  expect(view.frame('').text.footer).toContain('一部省略')
  view.input({ kind: 'click' })
  expect(view.frame('').text.main).toContain('次のタスク')
  expect(send).toHaveBeenCalledTimes(3)
  view.input({ kind: 'click' })
  await vi.waitFor(() => expect(view.frame('').text.main).toContain('再試行'))
  expect(send).toHaveBeenCalledTimes(4)
  view.input({ kind: 'click' })
  await vi.waitFor(() => expect(view.frame('').text.main).toContain('表示できません'))
  expect(send.mock.calls[4]![0]).toBe(send.mock.calls[3]![0])
  view.close()
})
it('removes links from lens list names and from task detail', async () => {
  const title = '確認 https://example.invalid/path'
  const send = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ id: 'home', title }))
    .mockResolvedValueOnce(Response.json({ kind: 'tasks#taskLists' }))
    .mockResolvedValueOnce(
      Response.json({
        kind: 'tasks#tasks',
        items: [{ kind: 'tasks#task', id: 'example', etag: '"version"', status: 'needsAction', title }],
      }),
    )
  vi.stubGlobal('fetch', send)
  const redraw = vi.fn()
  const view = new TaskColumns({ read: async () => source, close: vi.fn(), reject: vi.fn() }, redraw)
  await vi.waitFor(() => expect(redraw).toHaveBeenCalledOnce())
  expect(view.frame('').text.trigger).toContain('確認')
  expect(JSON.stringify(view.frame('').text)).not.toContain('example.invalid')
  view.input({ kind: 'click' })
  view.input({ kind: 'click' })
  expect(view.frame('').text.main).toBe('確認')
  view.close()
})

it('preserves retry after scrolling with no data', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('', { status: 503 })))
  const redraw = vi.fn()
  const view = new TaskColumns({ read: async () => source, close: vi.fn(), reject: vi.fn() }, redraw)
  await vi.waitFor(() => expect(redraw).toHaveBeenCalledOnce())
  view.input({ kind: 'scrollDown' })
  expect(view.frame('').text.main).toContain('再試行')
  view.close()
})
it.each(['ftp://127.0.0.1/a', 'file:///tmp/report'])('omits %s from list titles', async (title) => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({ id: 'home', title }))
      .mockResolvedValueOnce(Response.json({ kind: 'tasks#taskLists' }))
      .mockResolvedValueOnce(Response.json({ kind: 'tasks#tasks' })),
  )
  const redraw = vi.fn()
  const view = new TaskColumns({ read: async () => source, close: vi.fn(), reject: vi.fn() }, redraw)
  await vi.waitFor(() => expect(redraw).toHaveBeenCalledOnce())
  expect(view.frame('').text.trigger).not.toContain('://')
  view.close()
})
it('backs out of a pending task page to the list column and aborts just that request', async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ id: 'home', title: '自宅' }))
    .mockResolvedValueOnce(Response.json({ kind: 'tasks#taskLists' }))
    .mockResolvedValueOnce(Response.json({ kind: 'tasks#tasks', nextPageToken: 'more' }))
    .mockImplementationOnce(() => new Promise(() => {}))
  vi.stubGlobal('fetch', send)
  const redraw = vi.fn()
  const view = new TaskColumns({ read: async () => source, close: vi.fn(), reject: vi.fn() }, redraw)
  await vi.waitFor(() => expect(redraw).toHaveBeenCalledOnce())
  view.input({ kind: 'click' })
  view.input({ kind: 'click' })
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(4))
  expect(view.input({ kind: 'doubleClick' })).toBe(true)
  expect(send.mock.calls[3]![1].signal.aborted).toBe(true)
  expect(view.frame('').text.footer).toContain('全リスト')
  expect(source.signal.aborted).toBe(false)
  view.close()
})
it.each(['TODO:買い物', 'MTG:10:30', 'Re:面談'])(
  'retains ordinary headings such as %s in task detail',
  async (title) => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ id: 'home', title }))
      .mockResolvedValueOnce(Response.json({ kind: 'tasks#taskLists' }))
      .mockResolvedValueOnce(
        Response.json({
          kind: 'tasks#tasks',
          items: [{ kind: 'tasks#task', id: 'a', etag: '"v"', title, status: 'needsAction' }],
        }),
      )
    vi.stubGlobal('fetch', send)
    const redraw = vi.fn()
    const view = new TaskColumns({ read: async () => source, close: vi.fn(), reject: vi.fn() }, redraw)
    await vi.waitFor(() => expect(redraw).toHaveBeenCalledOnce())
    expect(view.frame('').text.main).toContain(title)
    view.input({ kind: 'click' })
    view.input({ kind: 'click' })
    expect(view.frame('').text.main).toBe(title)
    view.close()
  },
)
