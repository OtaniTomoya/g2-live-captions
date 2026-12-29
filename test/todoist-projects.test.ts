import { afterEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { probeTodoist, todoistProjects } from '../src/todoist-projects'

const sample = {
  inbox_project: false,
  access: null,
  id: 'work',
  name: '仕事',
  is_shared: false,
  is_archived: false,
  is_deleted: false,
  is_frozen: false,
  role: 'READ_WRITE',
}
const endpoint = 'https://api.todoist.com/api/v1/projects'
afterEach(() => vi.unstubAllGlobals())
function setup() {
  const controller = new AbortController()
  const token = 'a'.repeat(40)
  const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
  const send = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', send)
  const source = {
    account: crypto.randomUUID(),
    settings,
    token,
    signal: controller.signal,
    current: vi.fn(() => true),
    verifyTodoist: vi.fn(async () => true),
  }
  settings.todoist = { apiKey: token, generation: source.account }
  return { source, send, controller, load: todoistProjects(source) }
}
it('limits discovery to personal projects, pages on demand and validates before returning an opaque id', async () => {
  const { send, source, load } = setup()
  const results = [
    { is_shared: true },
    { workspace_id: 'team' },
    { role: 'READ_ONLY' },
    { is_frozen: true },
    { is_archived: true },
    { is_deleted: true },
    { name: '⠀' },
    { name: source.token },
    { name: '\u202e仕事' },
    { role: undefined },
  ].map((part, i) => ({ ...sample, ...part, id: String(i) }))
  send
    .mockResolvedValueOnce(Response.json({ results: [...results, sample], next_cursor: 'cursor+/=' }))
    .mockResolvedValueOnce(Response.json({ results: [], next_cursor: null }))
    .mockResolvedValueOnce(Response.json(sample))
  const page = await load()
  if ('error' in page) throw Error()
  expect(page.unsupported).toBe(results.length)
  expect(JSON.stringify(page.items)).toEqual(JSON.stringify([{ title: '仕事', position: results.length + 1 }]))
  expect(send).toHaveBeenCalledTimes(1)
  expect(await page.next?.()).toMatchObject({ items: [], incomplete: false })
  expect(await page.items[0]!.confirm()).toEqual({ account: source.account, list: sample.id })
  expect(send.mock.calls.map((c) => c[0])).toEqual([
    endpoint + '?limit=100',
    endpoint + '?limit=100&cursor=cursor%2B%2F%3D',
    endpoint + '/work',
  ])
  for (const [, init] of send.mock.calls)
    expect(init).toMatchObject({
      method: 'GET',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      headers: { Authorization: 'Bearer ' + source.token },
    })
})
it.each([
  { access: 'public' },
  { inbox_project: undefined },
  { name: '別名' },
  { id: 'other' },
  { workspace_id: 'team' },
  { is_shared: true },
  { is_deleted: true },
  { role: 'READ_ONLY' },
])('rejects project changes %j', async (patch) => {
  const { send, load } = setup()
  send
    .mockResolvedValueOnce(Response.json({ results: [sample] }))
    .mockResolvedValueOnce(Response.json({ ...sample, ...patch }))
  const page = await load()
  if ('error' in page) throw Error()
  expect(await page.items[0]!.confirm()).toEqual({ error: 'changed' })
})
it.each([401, 403, 429, 500])('never reflects failures or automatically retries %s', async (status) => {
  const { send, load, source } = setup()
  send.mockResolvedValueOnce(new Response(source.token, { status }))
  expect(await load()).toEqual({ error: status === 429 ? 'rate' : status === 500 ? 'unavailable' : 'access' })
  expect(send).toHaveBeenCalledTimes(1)
})
it.each(['private', 'cancel', 'stale', 'stored', 'foreign'])('makes no requests for %s', async (reason) => {
  const { send, controller, source } = setup()
  if (reason === 'private') source.settings.privateMode = true
  if (reason === 'cancel') controller.abort()
  if (reason === 'stale') source.current.mockReturnValue(false)
  if (reason === 'stored') source.settings.search.tavily.apiKey = source.token.slice(0, 22)
  if (reason === 'foreign') source.token = 'github_pat_' + source.token
  expect(await todoistProjects(source)()).toHaveProperty('error')
  expect(send).not.toHaveBeenCalled()
})
it('rejects repeated ids and cursors', async () => {
  const { send, load } = setup()
  send
    .mockResolvedValueOnce(Response.json({ results: [sample], next_cursor: 'next' }))
    .mockResolvedValueOnce(Response.json({ results: [sample] }))
    .mockResolvedValueOnce(Response.json({ results: [], next_cursor: 'next' }))
  const page = await load()
  if ('error' in page) throw Error()
  expect(await page.next?.()).toEqual({ error: 'changed' })
  expect(await page.next?.()).toEqual({ error: 'unsafe' })
})
it('flags truncation at page 100 and cannot read further', async () => {
  const { send, load } = setup()
  let n = 0
  send.mockImplementation(async () => Response.json({ results: [], next_cursor: String(++n) }))
  let page = await load()
  while (!('error' in page) && page.next && n < 101) page = await page.next()
  expect(page).toMatchObject({ incomplete: true })
  expect(page).not.toHaveProperty('next')
  expect(n).toBe(100)
})
it.each(['ghp_', 'gho_', 'xoxb-', 'sk-', 'g2dav_'])('does not accept another service prefix %s', async (prefix) => {
  const { source, send } = setup()
  source.token = prefix + 'a'.repeat(36)
  source.settings.todoist = null
  expect(await probeTodoist(source)).toEqual({ error: 'unsafe' })
  expect(send).not.toHaveBeenCalled()
})
it.each(['invalid', 'oversize', 'redirect', 'oversizedPage', 'path', 'secretId', 'secretCursor'])(
  'fails closed on %s',
  async (reason) => {
    const { source, load, send } = setup()
    const value =
      reason === 'oversize'
        ? new Response(' '.repeat(524289) + '{"results":[]}')
        : reason === 'invalid'
          ? new Response('{')
          : reason === 'oversizedPage'
            ? Response.json({ results: Array.from({ length: 101 }, (_, i) => ({ ...sample, id: String(i) })) })
            : reason === 'path'
              ? Response.json({ results: [{ ...sample, id: '../other' }] })
              : reason === 'secretId'
                ? Response.json({ results: [{ ...sample, id: source.token }] })
                : reason === 'secretCursor'
                  ? Response.json({ results: [sample], next_cursor: source.token })
                  : Object.defineProperty(Response.json({ results: [sample] }), 'redirected', { value: true })
    send.mockResolvedValueOnce(value)
    expect(await load()).toHaveProperty('error')
    expect(send).toHaveBeenCalledTimes(1)
  },
)
it('rejects both pending and subsequent reads after the account changes', async () => {
  const { source, load, send } = setup()
  send
    .mockResolvedValueOnce(Response.json({ results: [sample], next_cursor: 'second' }))
    .mockImplementationOnce(async () => {
      source.current.mockReturnValue(false)
      return Response.json(sample)
    })
  const page = await load()
  if ('error' in page) throw Error()
  expect(await page.items[0]!.confirm()).toEqual({ error: 'cancelled' })
  expect(await page.next?.()).toEqual({ error: 'cancelled' })
  expect(send).toHaveBeenCalledTimes(2)
})
it.each(['disconnect', 'token', 'generation'])(
  'requires the same saved credential before every new request after %s',
  async (change) => {
    const { source, send } = setup()
    const settings = source.settings
    settings.todoist = { apiKey: source.token, generation: source.account }
    const open = todoistProjects(source)
    send.mockResolvedValueOnce(Response.json({ results: [sample], next_cursor: 'second' }))
    const result = await open()
    if ('error' in result) throw Error()
    if (change === 'disconnect') settings.todoist = null
    else if (change === 'token') settings.todoist.apiKey = 'b'.repeat(40)
    else settings.todoist.generation = crypto.randomUUID()
    expect(await result.next?.()).toEqual({ error: 'cancelled' })
    expect(await result.items[0]!.confirm()).toEqual({ error: 'cancelled' })
    expect(send).toHaveBeenCalledTimes(1)
  },
)
it('only probes an explicit candidate before connection and never offers project selection', async () => {
  const { source, send } = setup()
  send.mockResolvedValueOnce(Response.json({ results: [sample], next_cursor: 'second' }))
  source.settings.todoist = null
  expect(await probeTodoist(source)).toEqual({ connected: true })
  source.settings.todoist = { apiKey: 'b'.repeat(40), generation: crypto.randomUUID() }
  expect(await probeTodoist(source)).toEqual({ error: 'cancelled' })
  expect(send).toHaveBeenCalledTimes(1)
})
it('rechecks persistent access on receipt and before paging, selection or probing', async () => {
  const { source, load, send } = setup()
  send
    .mockResolvedValueOnce(Response.json({ results: [sample], next_cursor: 'another' }))
    .mockResolvedValueOnce(Response.json(sample))
  const page = await load()
  if ('error' in page) throw Error()
  source.verifyTodoist.mockResolvedValueOnce(true).mockResolvedValue(false)
  expect(await page.items[0]!.confirm()).toEqual({ error: 'cancelled' })
  expect(await page.next?.()).toEqual({ error: 'cancelled' })
  expect(await page.items[0]!.confirm()).toEqual({ error: 'cancelled' })
  source.settings.todoist = null
  expect(await probeTodoist(source)).toEqual({ error: 'cancelled' })
  expect(send).toHaveBeenCalledTimes(2)
})
