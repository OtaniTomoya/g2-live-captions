import { afterEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, newResetId, SettingsSchema } from '../src/config'
import { googleTaskLists } from '../src/google-task-lists'

const entry = { id: 'first', title: '仕事' }
const data = { kind: 'tasks#taskLists', items: [entry, { ...entry, id: 'second' }], nextPageToken: 'cursor+/=' }
function setup(account = newResetId()) {
  const controller = new AbortController()
  const token = 'synthetic-access'
  const current = vi.fn((id: string) => id === account)
  const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
  const network = vi.fn(async () => Response.json(data))
  vi.stubGlobal('fetch', network)
  return {
    network,
    current,
    controller,
    token,
    settings,
    account,
    load: googleTaskLists({ current, account, token, signal: controller.signal, settings }),
  }
}
afterEach(() => vi.unstubAllGlobals())
it('confirms only the selected concrete id and pages on demand', async () => {
  const { network, account, load, token } = setup()
  const result = await load()
  if ('error' in result) throw Error(result.error)
  expect(network).toHaveBeenCalledExactlyOnceWith(
    'https://tasks.googleapis.com/tasks/v1/users/@me/lists?maxResults=100',
    expect.objectContaining({
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      headers: { Authorization: 'Bearer ' + token },
    }),
  )
  network.mockResolvedValueOnce(Response.json(data.items[1]))
  expect(await result.items[1]!.confirm()).toEqual({ account, list: 'second' })
  expect(network).toHaveBeenLastCalledWith(
    'https://tasks.googleapis.com/tasks/v1/users/@me/lists/second',
    expect.anything(),
  )
  network.mockResolvedValueOnce(Response.json({ kind: data.kind }))
  expect(await result.next!()).toEqual({ items: [], incomplete: false })
  expect(network).toHaveBeenLastCalledWith(expect.stringContaining('pageToken=cursor%2B%2F%3D'), expect.anything())
})
it.each([
  { ...entry, title: '改名' },
  { ...entry, id: 'elsewhere' },
])('refuses changed target %#', async (row) => {
  const { network, load } = setup()
  const result = await load()
  if ('error' in result) throw Error()
  network.mockResolvedValueOnce(Response.json(row))
  expect(await result.items[0]!.confirm()).toEqual({ error: 'changed' })
})
it.each(['private', 'replaced', 'abort'])('discards existing selections on %s', async (kind) => {
  const { network, controller, settings, current, load } = setup()
  const result = await load()
  if ('error' in result) throw Error()
  if (kind === 'private') settings.privateMode = true
  else if (kind === 'replaced') current.mockReturnValue(false)
  else controller.abort()
  expect(await result.items[0]!.confirm()).toEqual({ error: 'cancelled' })
  expect(await result.next!()).toEqual({ error: 'cancelled' })
  expect(network).toHaveBeenCalledOnce()
})
it('drops a late result', async () => {
  const { current, load, network } = setup()
  network.mockImplementationOnce(async () => {
    current.mockReturnValue(false)
    return Response.json(data)
  })
  expect(await load()).toEqual({ error: 'cancelled' })
})
it.each([
  { items: [entry, entry] },
  { items: [{ ...entry, id: '@default' }] },
  { items: [{ ...entry, id: '../foo' }] },
  { items: [{ ...entry, title: 'synthetic-access' }] },
  { nextPageToken: 'synthetic-access' },
  { items: [{ ...entry, title: 'x'.repeat(600000) }] },
])('refuses malformed or sensitive response %#', async (patch) => {
  const { load, network } = setup()
  network.mockResolvedValueOnce(Response.json({ ...data, ...patch }))
  expect(await load()).toHaveProperty('error')
  expect(network).toHaveBeenCalledOnce()
})
it.each([
  [401, 'access'],
  [403, 'access'],
  [429, 'rate'],
  [503, 'unavailable'],
] as const)('does not retry %s', async (status, error) => {
  const { network, load } = setup()
  network.mockResolvedValueOnce(new Response(null, { status }))
  expect(await load()).toEqual({ error })
  expect(network).toHaveBeenCalledOnce()
})
it('rejects duplicate IDs across pages and numbers same-name candidates', async () => {
  const { network, load } = setup()
  const first = await load()
  if ('error' in first) throw Error()
  expect(first.items.map((item) => item.position)).toEqual([1, 2])
  network.mockResolvedValueOnce(Response.json({ kind: data.kind, items: [entry] }))
  expect(await first.next!()).toEqual({ error: 'changed' })
})
it('rejects cycles across multiple page tokens', async () => {
  const { network, load } = setup()
  const first = await load()
  if ('error' in first) throw Error()
  network.mockResolvedValueOnce(Response.json({ kind: data.kind, nextPageToken: 'another' }))
  const second = await first.next!()
  if ('error' in second) throw Error()
  network.mockResolvedValueOnce(Response.json({ kind: data.kind, nextPageToken: data.nextPageToken }))
  expect(await second.next!()).toEqual({ error: 'unsafe' })
  expect(network).toHaveBeenCalledTimes(3)
})
it.each([true, false])('keeps page 100 and flags incomplete results only when another page exists %s', async (more) => {
  const { network, load } = setup()
  let count = 0
  network.mockImplementation(async () => {
    count++
    return Response.json({
      kind: data.kind,
      items: [{ ...entry, id: 'item' + count }],
      nextPageToken: count < 100 || more ? 'page' + count : undefined,
    })
  })
  let page = await load()
  for (let i = 1; i < 100; i++) {
    if ('error' in page) throw Error(page.error)
    page = await page.next!()
  }
  if ('error' in page) throw Error(page.error)
  expect(page.items[0]?.position).toBe(100)
  expect(page.next).toBeUndefined()
  expect(page.incomplete).toBe(more)
  expect(network).toHaveBeenCalledTimes(100)
})
it.each(['\u200b\u2800', 'synthetic-\u2800access', 'synthetic-\u034faccess'])(
  'refuses invisible titles and disguised access values %#',
  async (title) => {
    const { load, network } = setup()
    network.mockResolvedValueOnce(Response.json({ kind: data.kind, items: [{ ...entry, title }] }))
    expect(await load()).toEqual({ error: 'unsafe' })
  },
)
it('discards the confirmation response after reconnecting', async () => {
  const { load, network, current } = setup()
  const page = await load()
  if ('error' in page) throw Error()
  network.mockImplementationOnce(async () => {
    current.mockReturnValue(false)
    return Response.json(entry)
  })
  expect(await page.items[0]!.confirm()).toEqual({ error: 'cancelled' })
})
it('returns a fixed error if the transport rejects with sensitive text', async () => {
  const { network, load, token } = setup()
  network.mockRejectedValueOnce(new Error(token))
  expect(await load()).toEqual({ error: 'unavailable' })
})
it('requires a connection generation before making any request', async () => {
  const { network, load } = setup('not-a-connection')
  expect(await load()).toEqual({ error: 'unsafe' })
  expect(network).not.toHaveBeenCalled()
})
