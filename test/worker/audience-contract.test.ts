import { reset, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env as bindings } from 'cloudflare:workers'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import worker, { type Env } from '../../worker/audience'

const env = bindings as unknown as { ROOMS: DurableObjectNamespace } & Env
const hour = 3600000
const start = Date.UTC(2031, 3, 2)
const guestOrigin = 'https://questions.invalid'
const appOrigin = 'https://app.invalid'
let ip = 0
function post(body: Record<string, string>, owner = false, address?: string) {
  return worker.fetch(
    new Request(guestOrigin + (owner ? '/present' : '/guest'), {
      method: 'POST',
      headers: {
        Origin: owner ? appOrigin : guestOrigin,
        'CF-Connecting-IP': address ?? '192.0.2.' + (++ip % 240),
        ...(owner ? { Authorization: 'Bearer ' + env.QUESTION_KEY } : {}),
      },
      body: new URLSearchParams(body),
    }),
    env,
  )
}
async function ok(body: Record<string, string>, owner = false) {
  const response = await post(body, owner)
  expect(response.status).toBe(200)
  return response.json() as Promise<Record<string, string>>
}
beforeEach(() => {
  vi.useFakeTimers({ now: start, toFake: ['Date'] })
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  await reset()
})
it('§110 expires the old session even when its short code is reassigned', async () => {
  // Hold only the code generator constant. Session and guest secrets must stay independent.
  const native = crypto.getRandomValues.bind(crypto)
  vi.spyOn(crypto, 'getRandomValues').mockImplementation((array) => {
    if (array instanceof Uint8Array && array.length === 6) array.fill(5)
    else native(array)
    return array
  })
  const { code, session } = await ok({ action: 'start' }, true)
  const { guest } = await ok({ action: 'join', code: code! })
  const room = { code: code!, session: session! }
  const stub = env.ROOMS.getByName(room.code)
  await ok({ ...room, action: 'ask', guest: guest!, requestId: 'a'.repeat(32), text: '次の予定は？' })
  expect((await post({ action: 'start' }, true)).ok).toBe(false)
  await ok({ ...room, action: 'close' }, true)
  vi.setSystemTime(start + 11 * hour)
  await ok({ ...room, action: 'close' }, true)
  expect(await runInDurableObject(stub, (_, ctx) => ctx.storage.getAlarm())).toBe(start + 12 * hour)
  vi.setSystemTime(start + 12 * hour)
  expect(await runDurableObjectAlarm(stub)).toBe(true)
  const next = await ok({ action: 'start' }, true)
  expect(next.code).toBe(code)
  expect(next.session).not.toBe(session)
  // An old QR must not silently join a new audience that inherited this code.
  expect((await post({ action: 'join', ...room })).ok).toBe(false)
  expect(await ok({ action: 'join', code: room.code, session: next.session! })).toMatchObject({
    session: next.session,
    guest: expect.any(String),
  })
  expect((await post({ ...room, action: 'close' }, true)).ok).toBe(false)
  expect((await post({ ...room, action: 'list', session: next.session!, guest: guest! })).ok).toBe(false)
  expect(await ok({ ...room, action: 'list', session: next.session! }, true)).toMatchObject({ questions: [] })
})

it('§110 keeps a retry idempotent and applies a stale presenter tap to the original question', async () => {
  const { code, session } = await ok({ action: 'start' }, true)
  const room = { code: code!, session: session! }
  const join = async () => ({ ...room, guest: (await ok({ action: 'join', code: room.code })).guest! })
  const first = await join()
  const second = await join()
  const ask = { ...first, action: 'ask', requestId: 'b'.repeat(32), text: '次回はいつですか？', name: '参加者A' }
  const [a, retry] = await Promise.all([ok(ask), ok(ask)])
  expect(a.id).toBeTruthy()
  expect(retry.id).toBe(a.id)
  expect((await post({ ...ask, text: '変更した質問' })).ok).toBe(false)
  const b = await ok({ ...second, action: 'ask', requestId: 'c'.repeat(32), text: '資料はありますか？' })
  const list = () => ok({ ...room, action: 'list' }, true)
  expect((await list()).questions).toMatchObject([
    { id: a.id, votes: 0 },
    { id: b.id, votes: 0 },
  ])
  const vote = { ...first, action: 'vote', id: b.id! }
  await Promise.all([ok(vote), ok(vote)])
  expect((await ok({ ...first, action: 'list' })).questions).toMatchObject([{ voted: true }, { voted: false }])
  expect((await ok({ ...second, action: 'list' })).questions).toMatchObject([{ voted: false }, { voted: false }])
  const ranked = await list()
  expect(ranked.questions).toMatchObject([
    { id: b.id, votes: 1 },
    { id: a.id, votes: 0 },
  ])
  expect(JSON.stringify(ranked)).not.toContain(first.guest)
  expect((await post({ ...first, action: 'answer', id: a.id! })).ok).toBe(false)
  await ok({ ...room, action: 'answer', id: a.id! }, true)
  expect((await list()).questions).toMatchObject([{ id: b.id, votes: 1 }])
  expect((await post({ ...second, action: 'vote', id: a.id! })).ok).toBe(false)
})

it('§110 enforces automatic close before a delayed alarm and purges on schedule', async () => {
  const { code, session } = await ok({ action: 'start' }, true)
  const room = { code: code!, session: session! }
  const { guest } = await ok({ action: 'join', code: room.code })
  const stub = env.ROOMS.getByName(room.code)
  const alarm = () => runInDurableObject(stub, (_, ctx) => ctx.storage.getAlarm())
  vi.setSystemTime(start + hour)
  await runDurableObjectAlarm(stub)
  expect(await alarm()).toBe(start + 24 * hour)
  vi.setSystemTime(start + 12 * hour)
  expect((await post({ ...room, action: 'list', guest: guest! })).ok).toBe(false)
  expect((await post({ code: room.code, action: 'join' })).ok).toBe(false)
  vi.setSystemTime(start + 24 * hour)
  expect(await runDurableObjectAlarm(stub)).toBe(true)
  expect(await alarm()).toBeNull()
  expect(
    await runInDurableObject(stub, (_, ctx) =>
      ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE name IN ('guests','questions','votes')").toArray(),
    ),
  ).toEqual([])
})

it('§110 separates guest and presenter origins and never echoes the owner secret', async () => {
  const url = guestOrigin + '/present'
  const headers = {
    'CF-Connecting-IP': '192.0.2.245',
    Origin: appOrigin,
    Authorization: 'Bearer ' + env.QUESTION_KEY,
  }
  const preflight = await worker.fetch(
    new Request(url, {
      method: 'OPTIONS',
      headers: {
        Origin: appOrigin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Authorization, Content-Type',
      },
    }),
    env,
  )
  expect(preflight.status).toBe(204)
  expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe(appOrigin)
  expect(preflight.headers.get('Access-Control-Allow-Headers')?.toLowerCase()).toContain('authorization')
  for (const [target, changes] of [
    [url, { Origin: guestOrigin }],
    [url, { Origin: 'null' }],
    [url, { Cookie: 'x=1' }],
    [url, { Authorization: '' }],
    [url, { Authorization: 'Bearer ' + env.QUESTION_KEY.slice(0, -1) + 'z' }],
    [url + '?room=abc', {}],
    ['https://other.invalid/present', {}],
    [guestOrigin + '/guest', { Origin: guestOrigin }],
  ] as const) {
    const result = await worker.fetch(
      new Request(target, {
        method: 'POST',
        headers: { ...headers, ...changes },
        body: new URLSearchParams({ action: 'start' }),
      }),
      env,
    )
    expect(result.ok).toBe(false)
    expect(result.headers.get('Cache-Control')).toBe('no-store')
    expect(await result.text()).not.toContain(env.QUESTION_KEY)
  }
})

it('§110 rejects invalid guest content without storing a partial question', async () => {
  const { code, session } = await ok({ action: 'start' }, true)
  const room = { code: code!, session: session! }
  const { guest } = await ok({ action: 'join', code: room.code })
  const ask = { ...room, guest: guest!, action: 'ask', requestId: 'd'.repeat(32), text: '質問' }
  for (const change of [
    { text: ' ' },
    { text: 'tel:*123%23' },
    { name: 'sms:?body=hello' },
    { text: '-' + 'a'.repeat(31) },
    { name: 'a'.repeat(31) + '-' },
    { text: '?key=abc' },
    { name: '?api_key=abc' },
    { text: 'b'.repeat(40) },
    { name: 'tel:0123456789' },
    { text: '//192.0.2.1/path' },
    { text: env.QUESTION_KEY },
    { name: guest! },
    { text: 'API_KEY-xxxxxxxx' },
    { text: '文'.repeat(500) },
    { name: 'a'.repeat(100) },
    { name: '名前\u202e' },
    { text: 'https://example.invalid' },
    { text: 'x'.repeat(17000) },
    { answered: 'true' },
  ]) {
    expect((await post({ ...ask, ...change })).ok).toBe(false)
  }
  expect((await ok({ ...room, action: 'list' }, true)).questions).toEqual([])
})

it('§110 retries the last accepted question at quota and rejects new submissions after answering', async () => {
  const { code, session } = await ok({ action: 'start' }, true)
  const room = { code: code!, session: session! }
  const { guest } = await ok({ action: 'join', code: room.code })
  const ask = (i: number) => ({
    ...room,
    guest: guest!,
    action: 'ask',
    requestId: String(i).padStart(32, '0'),
    text: '𠮷'.repeat(239) + i,
    name: '客'.repeat(32),
  })
  for (let i = 1; i < 5; i++) await ok(ask(i))
  const last = await ok(ask(5))
  expect(last.id).toBeTruthy()
  expect(await ok(ask(5))).toMatchObject({ id: last.id })
  await ok({ ...room, action: 'answer', id: last.id! }, true)
  expect((await post(ask(6))).ok).toBe(false)
  expect((await ok({ ...room, action: 'list' }, true)).questions).toHaveLength(4)
  await ok({ ...room, action: 'close' }, true)
  expect((await post(ask(5))).ok).toBe(false)
})

it('§110 caps the room including answered questions and separates simultaneous rooms', async () => {
  const { code, session } = await ok({ action: 'start' }, true)
  const room = { code: code!, session: session! }
  const guest = (await ok({ action: 'join', ...room })).guest!
  const other = await ok({ action: 'start' }, true)
  expect((await post({ ...other, action: 'list', guest })).ok).toBe(false)
  const stub = env.ROOMS.getByName(room.code)
  await runInDurableObject(stub, (_, ctx) => {
    ctx.storage.sql.exec(
      'WITH RECURSIVE nums(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM nums WHERE i<499) INSERT INTO guests SELECT i FROM nums',
    )
    ctx.storage.sql.exec('INSERT INTO questions(id,answered) SELECT token,1 FROM guests LIMIT 100')
  })
  expect((await post({ ...room, action: 'join' })).status).toBe(409)
  expect((await post({ ...room, action: 'ask', guest, text: '質問', requestId: 'a'.repeat(32) })).status).toBe(409)
})

it('accepts Japanese sentences separated by full stops', async () => {
  const room = await ok({ action: 'start' }, true)
  const join = await ok({ ...room, action: 'join' })
  await ok({
    ...room,
    ...join,
    action: 'ask',
    requestId: 'a'.repeat(32),
    text: 'ありがとうございます。次回はいつですか？ Metadata：更新日はいつですか？',
  })
})
it('supports a shared venue address for joins and authenticated reads', async () => {
  const room = await ok({ action: 'start' }, true)
  const ip = '192.0.2.249'
  for (let i = 0; i < 200; i++) {
    const res = await post({ ...room, action: 'join' }, false, ip)
    expect(res.status).toBe(200)
    const { guest } = (await res.json()) as { guest: string }
    expect((await post({ ...room, guest, action: 'list' }, false, ip)).status).toBe(200)
  }
})
