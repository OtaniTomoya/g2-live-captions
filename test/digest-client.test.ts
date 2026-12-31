import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, parseSettings } from '../src/config'
import { deliverDigest, inspectDigest } from '../src/digest-client'
import { morningDay } from '../src/digest-wire'
import { DIGEST_WORKERS, digestOrigin, REMINDER_WORKERS, reminderOrigin } from '../src/providers'

const origin = 'https://digest.invalid'
const workers = DIGEST_WORKERS as Set<string>
const endpoint = { origin, apiKey: 'g2dg_' + 'A'.repeat(43) }
const binding = { pin: btoa('a'.repeat(32)), zone: 'Asia/Tokyo' }
const target = { ...endpoint, ...binding }
const data = { day: '2031-04-02', partial: true, items: ['図書館で返却'] }
const start = Date.UTC(2031, 3, 2)
const send = vi.fn<typeof fetch>()
const gate = () => ({
  settings: parseSettings(
    JSON.stringify({
      ...DEFAULT_SETTINGS,
      chesly: {
        apiKey: 'ck_live_' + 'z'.repeat(32),
        revision: crypto.randomUUID(),
        owner: { user: 'usr_demo', key: 'key_demo', scope: 'read' },
      },
    }),
  ),
  verify: vi.fn(async () => true),
  current: vi.fn(() => true),
  signal: new AbortController().signal,
})
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(start)
  workers.add(origin)
  vi.stubGlobal('origin', 'https://app.invalid')
  vi.stubGlobal(
    'fetch',
    send.mockReset().mockImplementation(async () => Response.json(binding)),
  )
})
afterEach(() => {
  workers.clear()
  ;(REMINDER_WORKERS as Set<string>).delete(origin)
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
it('inspects only the dedicated origin', async () => {
  const g = gate()
  expect(await inspectDigest(g, endpoint)).toEqual(binding)
  expect(String(send.mock.calls[0]?.[1]?.body)).toBe('action=inspect')
  ;(REMINDER_WORKERS as Set<string>).add(origin)
  expect(reminderOrigin()).toBeUndefined()
  expect(digestOrigin()).toBeUndefined()
  expect(await inspectDigest(g, endpoint)).toBeUndefined()
  workers.clear()
  expect(await inspectDigest(g, endpoint)).toBeUndefined()
  expect(send).toHaveBeenCalledOnce()
})
it('pins the morning and sends a bounded frozen projection only', async () => {
  const g = gate()
  send.mockResolvedValueOnce(Response.json(binding)).mockResolvedValueOnce(Response.json({ state: 'accepted' }))
  const mutable = { ...target }
  const payload = structuredClone(data)
  const done = deliverDigest(g, mutable, payload)
  mutable.origin = 'https://other.invalid'
  payload.items.push('後から追加')
  expect(await done).toBe('accepted')
  expect(g.verify).toHaveBeenCalledTimes(2)
  expect(send).toHaveBeenCalledTimes(2)
  for (const [url, init] of send.mock.calls) {
    expect(url).toBe(origin + '/digest')
    expect(init).toMatchObject({
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      headers: { Authorization: 'Bearer ' + endpoint.apiKey },
    })
  }
  expect(Object.fromEntries(send.mock.calls[1]![1]!.body as URLSearchParams)).toEqual({
    action: 'deliver',
    issued: String(start),
    day: data.day,
    pin: binding.pin,
    partial: 'yes',
    items: JSON.stringify(data.items),
  })
})
it('checks zone boundaries', () => {
  expect(morningDay(binding.zone, start - 10800001)).toBeUndefined()
  expect(morningDay(binding.zone, start - 10800000)).toBe(data.day)
  expect(morningDay(binding.zone, start + 10800000)).toBeUndefined()
})
it.each([
  'pin',
  'zone',
  'key',
  'origin',
  'private',
  'extra',
  'secret',
  'count',
  'day',
  'aborted',
  'late',
  'revoke',
  'clock',
  'host',
  'stored',
])('stops before delivery %s', async (kind) => {
  const g = gate()
  const dest = { ...target }
  const payload = structuredClone(data)
  if (kind === 'pin') dest.pin = btoa('b'.repeat(32))
  if (kind === 'zone') dest.zone = 'Asia/Seoul'
  if (kind === 'key') dest.apiKey = 'g2rm_' + 'A'.repeat(43)
  if (kind === 'origin') dest.origin = 'https://other.invalid'
  if (kind === 'private') g.settings.privateMode = true
  if (kind === 'extra') Object.assign(payload, { to: 'other@example.invalid' })
  if (kind === 'secret') payload.items = [endpoint.apiKey]
  if (kind === 'count') payload.items = Array(6).fill('担当')
  if (kind === 'day') payload.day = '2031-04-01'
  if (kind === 'aborted') g.signal = AbortSignal.abort()
  if (kind === 'stored') {
    g.settings.search.tavily.apiKey = 'sample-secret'
    payload.items = ['内容 sample-secret']
  }
  let checks = 0
  g.verify.mockImplementation(async () => {
    if (++checks === 2) {
      if (kind === 'clock') vi.setSystemTime(start - 1)
      if (kind === 'late') vi.setSystemTime(start + 10000)
      if (kind === 'host') workers.clear()
      if (kind === 'revoke') return false
    }
    return true
  })
  const result = await deliverDigest(g, dest, payload)
  expect(result).toBe(['pin', 'zone'].includes(kind) ? 'changed' : 'skipped')
  expect(send.mock.calls.length).toBeLessThanOrEqual(1)
  expect(send.mock.calls.every(([, init]) => String(init?.body) === 'action=inspect')).toBe(true)
})
it.each(['malformed', 'oversize', 'cancel', 'error', 'http', 'redirect', 'extra'])(
  'never retries after %s',
  async (kind) => {
    const g = gate()
    const abort = new AbortController()
    g.signal = abort.signal
    send.mockResolvedValueOnce(Response.json(binding)).mockImplementationOnce(async () => {
      if (kind === 'error') throw Error(endpoint.apiKey)
      if (kind === 'cancel') abort.abort()
      if (kind === 'http') return new Response(null, { status: 500 })
      if (kind === 'oversize') return new Response(' '.repeat(1025) + '{"state":"accepted"}')
      if (kind === 'extra') return Response.json({ state: 'accepted', text: 'extra' })
      if (kind === 'malformed') return new Response('oops')
      const res = Response.json({ state: 'accepted' })
      if (kind === 'redirect') Object.defineProperty(res, 'redirected', { value: true })
      return res
    })
    expect(await deliverDigest(g, target, data)).toBe('unknown')
    expect(send).toHaveBeenCalledTimes(2)
  },
)

it('skips without inspection if persisted approval was withdrawn', async () => {
  const g = gate()
  g.verify.mockResolvedValue(false)
  expect(await deliverDigest(g, target, data)).toBe('skipped')
  expect(send).not.toHaveBeenCalled()
})
it('distinguishes unavailable inspection from withdrawn approval', async () => {
  send.mockRejectedValueOnce(Error('offline'))
  expect(await deliverDigest(gate(), target, data)).toBe('unavailable')
  expect(send).toHaveBeenCalledOnce()
})
