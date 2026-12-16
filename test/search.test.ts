import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { applyEndpointEdit, parseSettings, redact, saveSettings, searchSchema, withoutKeys } from '../src/config'
import { AppDB, localDay, type Receipt, takeDailyCall } from '../src/db'
import { allowedSearx, isAllowedOrigin, SEARXNG_ORIGINS, TAVILY } from '../src/providers'
import { searchOnce } from '../src/search'

const host = 'https://search.example.invalid'
const sample = 'fixture-only'
const approved = SEARXNG_ORIGINS as Set<string>
const hit = { title: '資料', content: '参考', url: 'https://example.invalid/article' }
let db: AppDB
const send = vi.fn<typeof fetch>()
function context() {
  const defaults = parseSettings('').search
  const settings = { ...defaults, enabled: true, tavily: applyEndpointEdit(defaults.tavily, TAVILY, sample) }
  const controller = new AbortController()
  const ctx = { db, signal: controller.signal, current: () => settings }
  return { controller, settings, ctx, run: () => searchOnce(ctx, 'tavily', '資料') }
}
beforeEach(() => {
  db = new AppDB(crypto.randomUUID())
  send.mockReset().mockImplementation(async () => Response.json({ results: [hit] }))
  vi.stubGlobal('fetch', send)
})
afterEach(async () => {
  approved.delete(host)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await db.delete()
})
it('keeps search off on upgrade and isolates corrupt settings and credentials', () => {
  const s = parseSettings('{"version":2}')
  expect(s.search.enabled).toBe(false)
  s.sttProviders[0]!.endpoint.apiKey = 'speech-placeholder'
  s.search = context().settings
  expect(JSON.stringify(withoutKeys(s))).not.toContain(sample)
  expect(redact(sample + ' tvly-example1234', s)).toBe('*** ***')
  s.search.tavily.keyOrigin = 'https://example.invalid'
  const recovered = parseSettings(JSON.stringify(s))
  expect(recovered.search.enabled).toBe(false)
  expect(recovered.sttProviders[0]!.endpoint.apiKey).toBe('speech-placeholder')
  for (const kind of ['llm', 'stt'] as const) expect(isAllowedOrigin(TAVILY, kind)).toBe(false)
})
it('only accepts explicitly packaged disjoint HTTPS origins', () => {
  expect(allowedSearx(host)).toBe(false)
  for (const origin of [
    TAVILY,
    'https://api.openai.com',
    'https://api.deepgram.com',
    'http://search.example.invalid',
    host + '/x',
    host + '?x',
    host + '#x',
    'https://user@search.example.invalid',
  ]) {
    approved.add(origin)
    try {
      expect(allowedSearx(origin)).toBe(false)
    } finally {
      approved.delete(origin)
    }
  }
})
it('requires a bound key and both providers when fallback is enabled', async () => {
  const { settings, run } = context()
  settings.backup = true
  expect(searchSchema.safeParse(settings).success).toBe(false)
  expect(await run()).toMatchObject({ reason: 'config' })
  settings.backup = false
  settings.tavily = { ...settings.tavily, keyOrigin: host }
  expect(await run()).toMatchObject({ reason: 'config' })
  expect(send).not.toHaveBeenCalled()
  expect(await db.usage.count()).toBe(0)
})
it('never carries authorization across services and does not visit result URLs', async () => {
  approved.add(host)
  const { ctx, run, settings } = context()
  settings.searxng = host
  settings.backup = true
  expect(await run()).toEqual({ ok: true, hits: [hit] })
  expect(await searchOnce(ctx, 'searxng', '資料')).toEqual({ ok: true, hits: [hit] })
  expect(send).toHaveBeenCalledTimes(2)
  const [a, b] = send.mock.calls
  for (const req of [a, b])
    expect(req?.[1]).toMatchObject({
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      credentials: 'omit',
    })
  expect(a?.[0]).toBe(TAVILY + '/search')
  expect(a?.[1]?.headers).toMatchObject({ Authorization: 'Bearer ' + sample })
  expect(a?.[1]?.body).not.toContain(sample)
  expect(b?.[0]).toBe(host + '/search')
  expect(b?.[1]?.headers).toBeUndefined()
  expect(String(b?.[1]?.body)).toBe(new URLSearchParams({ q: '資料', format: 'json' }).toString())
})
it.each([
  [302, 'network'],
  [401, 'auth'],
  [403, 'auth'],
  [429, 'rate'],
  [432, 'quota'],
  [433, 'quota'],
  [400, 'request'],
  [503, 'server'],
] as const)('does not retry or expose a %i response', async (status, reason) => {
  send.mockResolvedValueOnce(new Response(sample, { status }))
  expect(await context().run()).toEqual({ ok: false, reason })
  expect(send).toHaveBeenCalledTimes(1)
  expect((await db.usage.toArray())[0]?.searchCalls).toBe(1)
})
it('bounds decoded response bytes, rejects unsafe links and malformed responses', async () => {
  const { run } = context()
  for (const body of [
    '{',
    JSON.stringify({ results: [{ ...hit, url: 'javascript:alert(1)' }] }),
    JSON.stringify({ results: [{ ...hit, content: 'あ'.repeat(180000) }] }),
  ]) {
    send.mockResolvedValueOnce(new Response(body))
    expect(await run()).toEqual({ ok: false, reason: 'invalid' })
  }
})
it('cancels a stalled body and keeps the committed charge', async () => {
  const { controller, run } = context()
  const cancel = vi.fn()
  send.mockResolvedValueOnce(new Response(new ReadableStream({ cancel })))
  const p = run()
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
  controller.abort()
  expect(await p).toEqual({ ok: false, reason: 'cancelled' })
  expect(cancel).toHaveBeenCalled()
  expect((await db.usage.toArray())[0]?.searchCalls).toBe(1)
})
it('serializes against competing calls and preserves the AI ledger', async () => {
  const { settings, run } = context()
  settings.daily = 2
  const day = localDay(Date.now())
  await db.usage.put({ day, llmCalls: 2, costUsd: 0.25 })
  await run()
  expect(await db.usage.get(day)).toMatchObject({ llmCalls: 2, costUsd: 0.25 })
  await Promise.all([run(), run(), run(), takeDailyCall(db, Date.now, () => 10)])
  expect(send).toHaveBeenCalledTimes(2)
  expect(await db.usage.get(day)).toMatchObject({ llmCalls: 3, searchCalls: 2 })
})
it('rolls back on cancellation, configuration change or midnight before commit', async () => {
  const { ctx, run, controller, settings } = context()
  let current = settings
  ctx.current = () => current
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const put = db.usage.put.bind(db.usage)
  for (const [reason, change] of [
    ['day', () => clock.mockReturnValue(now + 86400000)],
    [
      'cancelled',
      () => {
        current = { ...settings }
      },
    ],
    ['cancelled', () => controller.abort()],
  ] as const) {
    vi.spyOn(db.usage, 'put').mockImplementationOnce((row) => {
      change()
      return put(row)
    })
    const result = await run()
    expect(result).toEqual({ ok: false, reason })
    expect(await db.usage.count()).toBe(0)
    clock.mockReturnValue(now)
    current = settings
  }
  expect(send).not.toHaveBeenCalled()
})
it('blocks on corrupt counts, pending deletion or failed storage', async () => {
  const { run } = context()
  const day = localDay(Date.now())
  for (const searchCalls of [null, -1, 0.4, NaN]) {
    await db.usage.put({ day, llmCalls: 0, costUsd: null, searchCalls: searchCalls as number })
    expect(await run()).toMatchObject({ reason: 'usage' })
  }
  await db.usage.clear()
  await db.deletion.add({ scope: 'all', id: 'pending' })
  expect(await run()).toMatchObject({ reason: 'usage' })
  await db.deletion.clear()
  vi.spyOn(db.usage, 'put').mockImplementationOnce(() => {
    throw new Error(sample)
  })
  expect(await run()).toMatchObject({ reason: 'usage' })
  expect(send).not.toHaveBeenCalled()
})
it('disables search without losing valid credentials on a change of private build', async () => {
  const before = parseSettings('')
  before.search = { ...context().settings, searxng: host, backup: true }
  let raw = JSON.stringify(before)
  const s = parseSettings(raw)
  expect(s.search.enabled).toBe(false)
  await saveSettings(
    {
      get: async () => raw,
      set: async (_, value) => {
        raw = value
        return true
      },
    },
    { ...s, onboarded: true },
  )
  expect(parseSettings(raw).search.tavily.apiKey).toBe(sample)
  approved.add(host)
  try {
    before.search.tavily.keyOrigin = host
    expect(parseSettings(JSON.stringify(before)).search).toMatchObject({
      enabled: false,
      searxng: host,
      tavily: { apiKey: '' },
    })
  } finally {
    approved.delete(host)
  }
})
it('retains search calls through interleaved AI reservations and delayed settlement', async () => {
  const { run } = context()
  const receipts: Receipt[] = [{}, {}]
  await Promise.all(receipts.map((receipt) => takeDailyCall(db, Date.now, () => 10, undefined, { receipt })))
  await Promise.all([run(), run(), ...receipts.reverse().map((r) => r.settle!(1))])
  expect(await db.usage.get(localDay(Date.now()))).toMatchObject({
    llmCalls: 2,
    searchCalls: 2,
    costUsd: 2,
    estimate: { priced: 2, subtotal: 2 },
  })
})
it('skips non-web and credential-bearing results without losing valid sources', async () => {
  approved.add(host)
  const { ctx, settings } = context()
  settings.primary = 'searxng'
  settings.searxng = host
  send.mockResolvedValueOnce(
    Response.json({
      results: [
        { ...hit, url: 'magnet:?topic' },
        { ...hit, url: 'https://name@example.invalid' },
        ...Array(7).fill(hit),
      ],
    }),
  )
  expect(await searchOnce(ctx, 'searxng', '資料')).toEqual({ ok: true, hits: Array(5).fill(hit) })
})
it('bounds validation work even for a dense malformed list', async () => {
  send.mockResolvedValueOnce(Response.json({ results: [...Array(100).fill(null), hit] }))
  expect(await context().run()).toEqual({ ok: false, reason: 'invalid' })
})
it('bounds time waiting for a search body to ten seconds', async () => {
  const timer = new AbortController()
  const limit = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timer.signal)
  send.mockResolvedValueOnce(new Response(new ReadableStream({ start() {} })))
  const result = context().run()
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
  expect(limit).toHaveBeenCalledWith(10000)
  timer.abort()
  expect(await result).toEqual({ ok: false, reason: 'timeout' })
})
it('reserves manual headroom atomically even with two simultaneous name searches', async () => {
  const { settings, ctx, run } = context()
  settings.daily = 2
  const auto = () => searchOnce({ ...ctx, automatic: true }, 'tavily', '例示社')
  expect((await Promise.all([auto(), auto()])).filter((r) => r.ok)).toHaveLength(1)
  expect((await run()).ok).toBe(true)
  expect(send).toHaveBeenCalledTimes(2)
  expect(await db.usage.get(localDay(Date.now()))).toMatchObject({ searchCalls: 2, autoSearchCalls: 1 })
})
it.each([10, -1, 0.5, 11])('rejects exhausted or corrupt automatic counter %s', async (autoSearchCalls) => {
  const { ctx } = context()
  await db.usage.put({ day: localDay(Date.now()), llmCalls: 0, costUsd: null, searchCalls: 10, autoSearchCalls })
  expect((await searchOnce({ ...ctx, automatic: true }, 'tavily', '例示社')).ok).toBe(false)
  expect(send).not.toHaveBeenCalled()
})
