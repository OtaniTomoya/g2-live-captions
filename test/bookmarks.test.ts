import { beforeEach, expect, it, vi } from 'vitest'
import { searchBookmarks } from '../src/bookmarks'
import { DEFAULT_SETTINGS, loadSettings, SettingsSchema, saveSettings } from '../src/config'
import { bookmarkOrigin, KARAKEEP_ORIGINS, networkWhitelist } from '../src/providers'

const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const request = vi.fn<typeof fetch>()
const keeper = 'https://keeper.invalid'
const hosts = KARAKEEP_ORIGINS as Set<string>
const token = 'synthetic-bookmark-key'
const drop = {
  service: 'raindrop' as const,
  revision: crypto.randomUUID(),
  origin: 'https://api.raindrop.io',
  apiKey: token,
}
const keep = {
  service: 'karakeep' as const,
  revision: crypto.randomUUID(),
  origin: keeper,
  apiKey: 'synthetic-keeper-key',
}
settings.bookmarks = { raindrop: drop, karakeep: keep }
const query = '旅行 & 散歩'
const hit = { title: '旅', url: 'https://example.org/visit', content: '記録' }
const item = { title: hit.title, link: hit.url, excerpt: hit.content }
const run = (connection: Parameters<typeof searchBookmarks>[0] = drop, q = query) =>
  searchBookmarks(connection, q, settings, new AbortController().signal, () => true)
beforeEach(() => {
  const saved = [...hosts]
  hosts.clear()
  hosts.add(keeper)
  vi.stubGlobal('origin', 'https://app.invalid')
  vi.stubGlobal('fetch', request.mockReset())
  return () => {
    vi.unstubAllGlobals()
    hosts.clear()
    for (const host of saved) hosts.add(host)
  }
})
it.each([keep, drop])('GET only to bound $service with separate query', async (c) => {
  const payload =
    c === keep
      ? {
          bookmarks: [
            { note: 'hidden', content: { type: 'link', title: hit.title, url: hit.url, description: hit.content } },
          ],
        }
      : { result: true, items: [item] }
  request.mockResolvedValueOnce(Response.json(payload))
  expect(await run(c)).toEqual({ ok: true, hits: [hit], truncated: false })
  expect(request).toHaveBeenCalledOnce()
  const [url, init] = request.mock.calls[0]!
  const target = new URL(String(url))
  expect(target.origin).toBe(c.origin)
  expect(networkWhitelist()).toContain(c.origin)
  expect(target.pathname).toBe(c === keep ? '/api/v1/bookmarks/search' : '/rest/v1/raindrops/0')
  expect(Object.fromEntries(target.searchParams)).toEqual(
    c === keep ? { q: query, limit: '11', includeContent: 'false' } : { search: query, perpage: '11' },
  )
  expect(init).toMatchObject({
    method: 'GET',
    headers: { Authorization: 'Bearer ' + c.apiKey },
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
  })
  expect(init?.body).toBeUndefined()
})
it('blocks ambiguous hosts, swapped credentials and private requests', async () => {
  await run({ ...drop, origin: keep.origin })
  await run({ ...keep, origin: drop.origin })
  await searchBookmarks(drop, query, { ...settings, privateMode: true }, new AbortController().signal, () => true)
  hosts.clear()
  hosts.add(drop.origin)
  expect(bookmarkOrigin('raindrop')).toBeUndefined()
  await run(drop)
  expect(request).not.toHaveBeenCalled()
})
it.each([' ', 'a'.repeat(161), token, token.split('').join(' '), 'x\nq', 'a\u202eb'])(
  'does not transmit unsafe input %#',
  async (q) => {
    expect((await run(drop, q)).ok).toBe(false)
    expect(request).not.toHaveBeenCalled()
  },
)
it.each([401, 403, 429, 503])('reports %i without retry', async (status) => {
  request.mockResolvedValueOnce(new Response(null, { status }))
  expect(await run()).toEqual({ ok: false, reason: status === 429 ? 'rate' : status === 503 ? 'network' : 'access' })
  expect(request).toHaveBeenCalledOnce()
})
it('discards unsafe links, drops notes and caps results', async () => {
  request.mockResolvedValueOnce(
    Response.json({
      result: true,
      items: [
        { ...item, link: 'https://user@example.org' },
        { ...item, link: 'javascript:alert(1)' },
        { ...item, title: token },
        { ...item, title: '<b>text</b>' },
        item,
      ],
    }),
  )
  expect(await run()).toEqual({ ok: true, hits: [hit], truncated: true })
  request.mockResolvedValueOnce(Response.json({ result: true, items: Array(11).fill(item) }))
  const r = await run()
  expect(r.ok && r.truncated && r.hits.length).toBe(10)
})
it.each(['empty', 'invalid', 'unusable', 'huge', 'malformed', 'timeout', 'abort', 'stale'])(
  'handles %s without replay',
  async (kind) => {
    let active = true
    const local = new AbortController()
    if (kind === 'timeout') vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(AbortSignal.abort())
    request.mockImplementationOnce(async () => {
      if (kind === 'stale') active = false
      if (kind === 'abort') local.abort()
      if (kind === 'malformed') return new Response('{')
      if (kind === 'huge') return Response.json({ items: [], result: true, more: 'a'.repeat(512 * 1024) })
      if (kind === 'timeout') return new Promise(() => {})
      return Response.json({
        result: kind !== 'invalid',
        items: kind === 'empty' ? [] : [{ ...item, link: 'file:///a' }],
      })
    })
    try {
      const result = await searchBookmarks(drop, query, settings, local.signal, () => active)
      if (kind === 'empty') expect(result).toEqual({ ok: true, hits: [], truncated: false })
      else
        expect(result).toEqual({
          ok: false,
          reason:
            kind === 'unusable'
              ? 'unusable'
              : kind === 'timeout'
                ? 'timeout'
                : ['stale', 'abort'].includes(kind)
                  ? 'cancelled'
                  : 'invalid',
        })
      expect(request).toHaveBeenCalledOnce()
    } finally {
      vi.restoreAllMocks()
    }
  },
)
it('refuses known credentials in input and returned metadata', async () => {
  const local = structuredClone(settings)
  const secret = 'synthetic-secret'
  local.llmProviders[0]!.endpoint.apiKey = secret
  const lookup = (text: string) => searchBookmarks(drop, text, local, new AbortController().signal, () => true)
  expect((await lookup(secret)).ok).toBe(false)
  expect(request).not.toHaveBeenCalled()
  request.mockResolvedValueOnce(
    Response.json({
      result: true,
      items: [
        { ...item, excerpt: secret },
        { ...item, link: hit.url + '/' + secret },
      ],
    }),
  )
  expect(await lookup(query)).toEqual({ ok: false, reason: 'unusable' })
})
it.each([
  'https://api.openai.com',
  'https://accounts.google.com',
  'https://api.raindrop.io:8443',
  'https://api.tavily.com',
  'http://keeper.invalid',
  'https://app.invalid',
  'https://keeper.invalid/abc',
])('rejects an overlapping or noncanonical Karakeep origin %#', async (origin) => {
  hosts.clear()
  hosts.add(origin)
  expect(bookmarkOrigin('karakeep')).toBeUndefined()
  await run({ ...keep, origin })
  expect(request).not.toHaveBeenCalled()
})

it('accepts the saved revision, then refuses the stale one even on the same host', async () => {
  const row = { ...drop, service: 'raindrop' as const, revision: crypto.randomUUID() }
  const local = { ...settings, bookmarks: { raindrop: row, karakeep: null } }
  request.mockResolvedValueOnce(Response.json({ result: true, items: [item] }))
  const lookup = () => searchBookmarks(row, query, local, new AbortController().signal, () => true)
  expect((await lookup()).ok).toBe(true)
  local.bookmarks.raindrop = { ...row, revision: crypto.randomUUID() }
  expect((await lookup()).ok).toBe(false)
  expect(request).toHaveBeenCalledOnce()
})
it('does not reuse another service credential', async () => {
  const local = {
    ...settings,
    bookmarks: {
      raindrop: { ...drop, service: 'raindrop' as const, revision: crypto.randomUUID(), apiKey: keep.apiKey },
      karakeep: keep,
    },
  }
  expect((await searchBookmarks(keep, query, local, new AbortController().signal, () => true)).ok).toBe(false)
  expect(request).not.toHaveBeenCalled()
})

it('requires a saved record and matching key before dispatch', async () => {
  for (const row of [null, { ...drop, apiKey: 'synthetic-replaced' }]) {
    const local = { ...settings, bookmarks: { raindrop: row, karakeep: null } }
    expect(await searchBookmarks(drop, query, local, new AbortController().signal, () => true)).toEqual({
      ok: false,
      reason: 'config',
    })
  }
  expect(request).not.toHaveBeenCalled()
})
it('marks shortened excerpts and omits completely empty results', async () => {
  request.mockResolvedValueOnce(
    Response.json({ result: true, items: [{ link: hit.url }, { link: hit.url, excerpt: '旅'.repeat(601) }] }),
  )
  expect(await run()).toEqual({
    ok: true,
    hits: [{ ...hit, title: '題名なし', content: '旅'.repeat(599) + '…' }],
    truncated: true,
  })
})

it.each(['sk-proj-synthetic12345', 'tvly-synthetic12345', 'AIza' + 'a'.repeat(24)])(
  'refuses foreign formats %#',
  async (apiKey) => {
    const row = { ...drop, apiKey }
    const local = { ...settings, bookmarks: { ...settings.bookmarks, raindrop: row } }
    expect(await searchBookmarks(row, query, local, new AbortController().signal, () => true)).toEqual({
      ok: false,
      reason: 'config',
    })
    expect(request).not.toHaveBeenCalled()
  },
)
it('rejects a bookmark token reused by a provider on write and read', async () => {
  const local = structuredClone(settings)
  local.llmProviders[0]!.endpoint.apiKey = token
  const kv = { get: async () => JSON.stringify(local), set: vi.fn(async () => true) }
  await expect(saveSettings(kv, local)).rejects.toThrow()
  expect(kv.set).not.toHaveBeenCalled()
  await expect(loadSettings(kv)).rejects.toThrow()
})
it('filters embedded links before limiting to ten', async () => {
  request.mockResolvedValueOnce(
    Response.json({ result: true, items: [...Array(10).fill({ ...item, title: 'example.org' }), item] }),
  )
  expect(await run()).toEqual({ ok: true, hits: [hit], truncated: true })
})
