// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { calculatePKCECodeChallenge } from 'oauth4webapi'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CALENDAR_SCOPE } from '../src/calendar'
import { availableCalendar, calendarClient } from '../src/calendar-connection'
import { loadSettings, newResetId, parseSettings, redact, withoutKeys } from '../src/config'
import { allowedSearx, CALENDAR_WORKERS, isAllowedOrigin, SEARXNG_ORIGINS } from '../src/providers'
import { $, click, configured, disabled, harness, input, settle, top } from './helpers/ui'

const origin = 'https://calendar.invalid'
const workers = CALENDAR_WORKERS as Set<string>
const envelope = 'A'.repeat(16) + '.' + 'b'.repeat(32)
const record = { origin, envelope, generation: newResetId() }
const start = () => ({ code: 'A'.repeat(12), expires: Date.now() + 300000 })
const token = { access: 'access-fixture', scope: CALENDAR_SCOPE, envelope, expiresIn: 60 }
const response = (value: unknown) => new Response(JSON.stringify(value))
const submit = () => $('[data-testid="calendar-submit"]')
const field = () => $('[data-field="calendarCode"]')
const send = vi.fn<typeof fetch>()
beforeEach(() => {
  workers.add(origin)
  vi.stubGlobal('origin', 'https://app.invalid')
  vi.stubGlobal('fetch', send.mockReset())
})
afterEach(() => {
  workers.delete(origin)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
async function page(saved = false) {
  const h = await harness({ ...configured(), calendar: saved ? record : null })
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-calendar"]'))
  return h
}
async function begin() {
  const h = await page()
  send.mockResolvedValueOnce(response(start()))
  await click(submit())
  await vi.waitFor(() => expect(top().textContent).toContain(start().code))
  return h
}
it('pairs by S256 with a single explicit exchange and saves only the bound envelope', async () => {
  const h = await begin()
  expect(top().textContent).toContain(origin + '/connect')
  await input(field(), '11111111')
  expect(disabled(submit())).toBe(true)
  await input(field(), 'bbbbbbbb')
  send.mockResolvedValueOnce(response(token))
  submit().click()
  submit().click()
  await vi.waitFor(() => expect(top().textContent).toContain('連携しました'))
  expect(send.mock.calls.map((c) => c[0])).toEqual([origin + '/start', origin + '/finish'])
  for (const [, options] of send.mock.calls)
    expect(options).toMatchObject({
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      cache: 'no-store',
      method: 'POST',
      headers: { 'X-G2-Pair': '1' },
    })
  const fields = send.mock.calls[1]?.[1]?.body as URLSearchParams
  const verifier = fields.get('verifier')!
  expect(verifier).toHaveLength(43)
  expect(Object.fromEntries(fields)).toEqual({ code: start().code, confirmation: 'BBBBBBBB', verifier })
  expect(Object.fromEntries(send.mock.calls[0]![1]!.body as URLSearchParams)).toEqual({
    challenge: await calculatePKCECodeChallenge(verifier),
  })
  const saved = await loadSettings(h.kv)
  expect(saved.calendar).toMatchObject({ origin, envelope })
  for (const secret of [verifier, token.access, envelope]) {
    expect(top().innerHTML).not.toContain(secret)
    expect(JSON.stringify(withoutKeys(saved))).not.toContain(secret)
  }
  expect(redact(envelope, saved)).toBe('***')
  expect(JSON.stringify(h.kv.data)).not.toContain(token.access)
  expect(JSON.stringify(h.kv.data)).not.toContain(verifier)
  expect(await calendarClient(h.env.store).token()).toBe(token.access)
  expect(send).toHaveBeenCalledTimes(2)
  send.mockResolvedValueOnce(response({ revoked: true }))
  await click($('[data-testid="calendar-remove"]'))
  await vi.waitFor(() => expect(top().textContent).toContain('連携を解除しました'))
  expect(send.mock.calls[2]?.[0]).toBe(origin + '/revoke')
  expect((await loadSettings(h.kv)).calendar).toBeNull()
  await expect(calendarClient(h.env.store).token()).rejects.toThrow()
})
it('requires an isolated preconfigured service and secure app origin', async () => {
  workers.clear()
  await page()
  expect(top().textContent).toContain('専用ビルド')
  expect(top().querySelector('[data-testid="calendar-submit"]')).toBeNull()
  workers.add(origin)
  const search = SEARXNG_ORIGINS as Set<string>
  search.add(origin)
  try {
    expect(allowedSearx(origin)).toBe(false)
    expect(availableCalendar()).toBeUndefined()
  } finally {
    search.delete(origin)
  }
  for (const host of [origin, 'https://www.googleapis.com', 'https://oauth2.googleapis.com']) {
    expect(isAllowedOrigin(host, 'llm')).toBe(false)
    expect(isAllowedOrigin(host, 'stt')).toBe(false)
  }
  for (const app of ['null', 'http://app.invalid', origin]) {
    vi.stubGlobal('origin', app)
    expect(availableCalendar()).toBeUndefined()
  }
  expect(send).not.toHaveBeenCalled()
  expect(
    parseSettings(JSON.stringify({ ...configured(), calendar: { ...record, envelope: 'invalid' } })).calendar,
  ).toBeNull()
})
it('retains the pair across background but expires on return and cancels on tab change', async () => {
  const h = await begin()
  document.dispatchEvent(new Event('visibilitychange'))
  expect(top().textContent).toContain(start().code)
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 300000)
  window.dispatchEvent(new Event('pageshow'))
  await settle()
  expect(top().textContent).toContain('期限が切れ')
  clock.mockRestore()
  send.mockResolvedValueOnce(response(start())).mockResolvedValueOnce(response({ cancelled: true }))
  await click(submit())
  await vi.waitFor(() => expect(top().textContent).toContain(start().code))
  h.env.nav.selectTab('home')
  await settle()
  expect(send.mock.calls.at(-1)?.[0]).toBe(origin + '/cancel')
})
it.each([
  { scope: 'wrong' },
  { expiresIn: 0 },
  { envelope: 'wrong' },
  { access: 'bad value' },
  { access: 'x'.repeat(17000) },
])('rejects invalid credential responses (%#)', async (change) => {
  const h = await begin()
  await input(field(), 'BBBBBBBB')
  send.mockResolvedValueOnce(response({ ...token, ...change }))
  await click(submit())
  await vi.waitFor(() => expect(top().textContent).toContain('連携を確認できません'))
  expect(top().innerHTML).not.toContain(token.access)
  expect((await loadSettings(h.kv)).calendar).toBeNull()
})
it('rotates once, preserves identity and refreshes again at expiry', async () => {
  const h = await page(true)
  const client = calendarClient(h.env.store)
  const rotated = envelope + 'cccc'
  send.mockResolvedValueOnce(response({ ...token, envelope: rotated }))
  expect(await Promise.all([client.token(), client.token()])).toEqual([token.access, token.access])
  expect(send).toHaveBeenCalledOnce()
  expect((await loadSettings(h.kv)).calendar).toEqual({ ...record, envelope: rotated })
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60000)
  send.mockResolvedValueOnce(response({ ...token, access: 'next' }))
  expect(await client.token()).toBe('next')
  expect((send.mock.calls[1]![1]!.body as URLSearchParams).get('envelope')).toBe(rotated)
})
it('rejects late renewal and removes local data even if revoke fails', async () => {
  const h = await page(true)
  const client = calendarClient(h.env.store)
  const pending = defer<Response>()
  send.mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error(envelope))
  const refresh = expect(client.token()).rejects.toThrow()
  const clear = vi.spyOn(h.db.meetings, 'clear')
  await click($('[data-testid="calendar-remove"]'))
  await vi.waitFor(() => expect(top().textContent).toContain('このアプリのアクセス許可'))
  pending.resolve(response(token))
  await refresh
  expect(clear).toHaveBeenCalledOnce()
  expect(top().innerHTML).not.toContain(envelope)
  expect((await loadSettings(h.kv)).calendar).toBeNull()
})
it('never sends credentials to a replacement origin', async () => {
  const h = await page(true)
  workers.delete(origin)
  workers.add('https://other.invalid')
  try {
    const client = calendarClient(h.env.store)
    await expect(client.token()).rejects.toThrow()
    expect(await client.disconnect()).toEqual({ revoked: false, cleared: true })
    expect(send).not.toHaveBeenCalled()
  } finally {
    workers.delete('https://other.invalid')
  }
})
it('erases locally and warns on remote failure', async () => {
  const h = await page(true)
  send.mockResolvedValueOnce(new Response('', { status: 400 }))
  await h.env.deleteAll()
  await settle()
  expect(send.mock.calls[0]?.[0]).toBe(origin + '/revoke')
  expect((await loadSettings(h.kv)).calendar).toBeNull()
  expect(h.overlays.toasts.at(-1)?.message).toContain('許可を取り消し')
})
function defer<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
it('rejects renewal queued behind a replacement and keeps the new connection', async () => {
  const h = await page(true)
  const gate = defer<boolean>()
  const updated = { ...record, generation: newResetId() }
  const set = h.kv.set
  vi.spyOn(h.kv, 'set').mockImplementationOnce(async (k, v) => {
    await gate.promise
    return set(k, v)
  })
  const write = h.store.update((s) => ({ ...s, calendar: updated }))
  send.mockResolvedValueOnce(response(token))
  const queued = vi.spyOn(h.env.store, 'rotateCalendar')
  const pending = expect(calendarClient(h.env.store).token()).rejects.toThrow()
  await vi.waitFor(() => expect(queued).toHaveBeenCalled())
  gate.resolve(true)
  await write
  await pending
  expect((await loadSettings(h.kv)).calendar).toEqual(updated)
})
it('does not publish a token after a failed native write', async () => {
  const h = await begin()
  vi.spyOn(h.kv, 'set').mockResolvedValueOnce(false)
  send.mockResolvedValueOnce(response(token))
  await input(field(), 'BBBBBBBB')
  await click(submit())
  await vi.waitFor(() => expect(top().textContent).toContain('連携を確認できません'))
  expect(h.store.get().settings.calendar).toBeNull()
  await expect(calendarClient(h.env.store).token()).rejects.toThrow()
})
it('cancels a late exchange before erasing and refuses its old screen', async () => {
  const h = await begin()
  const client = calendarClient(h.env.store)
  const pending = defer<Response>()
  send.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(response({ cancelled: true }))
  await input(field(), 'BBBBBBBB')
  await click(submit())
  expect(send.mock.calls[1]?.[0]).toBe(origin + '/finish')
  await h.env.deleteAll()
  await settle()
  pending.resolve(response(token))
  await settle()
  expect((await loadSettings(h.kv)).calendar).toBeNull()
  await expect(client.token()).rejects.toThrow()
  expect(send.mock.calls.at(-1)?.[0]).toBe(origin + '/cancel')
})
it.each([23, 25])('refuses a noncanonical %i character ciphertext', (size) => {
  expect(
    parseSettings(JSON.stringify({ ...configured(), calendar: { ...record, envelope: envelope.slice(0, 17 + size) } }))
      .calendar,
  ).toBeNull()
})
it('reports a committed pairing when navigation follows the start of the native write', async () => {
  const h = await begin()
  const gate = defer<boolean>()
  const set = h.kv.set
  const write = vi.spyOn(h.kv, 'set').mockImplementationOnce(async (k, v) => {
    await gate.promise
    return set(k, v)
  })
  send.mockResolvedValueOnce(response(token))
  await input(field(), 'BBBBBBBB')
  await click(submit())
  await vi.waitFor(() => expect(write).toHaveBeenCalled())
  h.env.nav.selectTab('home')
  await settle()
  gate.resolve(true)
  await vi.waitFor(() => expect(h.overlays.toasts.at(-1)?.message).toContain('連携しました'))
  h.env.nav.selectTab('settings')
  await settle()
  expect(top().textContent).not.toContain('連携を中止')
  expect((await loadSettings(h.kv)).calendar).toMatchObject({ envelope })
})
it('uses the current exit lifetime for every new pairing', async () => {
  const h = await page()
  let exit = new AbortController()
  Object.defineProperty(h.controller, 'historySignal', { get: () => exit.signal })
  for (let i = 0; i < 2; i++) {
    send.mockResolvedValueOnce(response(start())).mockResolvedValueOnce(response({ cancelled: true }))
    await click(submit())
    await vi.waitFor(() => expect(top().textContent).toContain(start().code))
    exit.abort()
    exit = new AbortController()
    await settle()
    expect(top().textContent).not.toContain(start().code)
  }
  expect(send.mock.calls.filter(([url]) => url === origin + '/cancel')).toHaveLength(2)
})
it('carries pending revocation failure through full deletion', async () => {
  const h = await page(true)
  const pending = defer<Response>()
  send.mockReturnValueOnce(pending.promise)
  await click($('[data-testid="calendar-remove"]'))
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
  await settle()
  expect(top().querySelector('[data-testid="calendar-cancel"]')).toBeNull()
  expect(disabled(submit())).toBe(true)
  h.env.nav.selectTab('home')
  await settle()
  const erased = h.env.deleteAll()
  await settle()
  pending.resolve(new Response('', { status: 400 }))
  await erased
  await settle()
  expect(h.overlays.toasts.at(-1)?.message).toContain('許可を取り消し')
  expect(send).toHaveBeenCalledOnce()
})
it('keeps a successful pairing when access expires during native storage', async () => {
  const h = await begin()
  const set = h.kv.set
  vi.spyOn(h.kv, 'set').mockImplementationOnce(async (k, v) => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000)
    return set(k, v)
  })
  send
    .mockResolvedValueOnce(response({ ...token, expiresIn: 1 }))
    .mockResolvedValueOnce(response({ ...token, access: 'renewed' }))
  await input(field(), 'BBBBBBBB')
  await click(submit())
  await settle()
  expect((await loadSettings(h.kv)).calendar).toMatchObject({ envelope })
  expect(top().textContent).toContain('連携しました。')
  expect(await calendarClient(h.env.store).token()).toBe('renewed')
})
