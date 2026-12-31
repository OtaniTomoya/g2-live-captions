import { reset, runInDurableObject } from 'cloudflare:test'
import { env as bindings } from 'cloudflare:workers'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import worker, { DigestQueue, deliver, type Env } from '../../worker/digest'

const env = bindings as unknown as { QUEUE: DurableObjectNamespace } & Env
const start = Date.UTC(2031, 3, 2)
const url = 'https://digest.invalid/digest'
let ip = 0
function request(
  body: Record<string, string> | string,
  options: Record<string, string> = {},
  target = url,
  method = 'POST',
  service = env,
) {
  return worker.fetch(
    new Request(target, {
      method,
      headers: {
        Origin: 'https://app.invalid',
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: 'Bearer ' + env.MAIL_KEY,
        'CF-Connecting-IP': '192.0.2.' + (++ip % 240),
        ...options,
      },
      ...(method === 'OPTIONS' ? {} : { body: typeof body === 'string' ? body : new URLSearchParams(body) }),
    }),
    service,
  )
}
const sent = vi.fn<DigestQueue['send']>()
let pin = ''
const text = '資料の確認'
function body(at = start) {
  return {
    action: 'deliver',
    day: new Date(at + 9 * 3600000).toISOString().slice(0, 10),
    issued: String(at),
    items: JSON.stringify([text]),
    partial: 'yes',
    pin,
  }
}
async function state(at = start) {
  vi.setSystemTime(at)
  const response = await request(body(at))
  expect(response.status).toBe(200)
  const data = await response.text()
  expect(data).not.toContain(text)
  return JSON.parse(data).state
}
beforeEach(async () => {
  await reset()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(start)
  sent.mockReset().mockResolvedValue(undefined)
  vi.spyOn(DigestQueue.prototype, 'send').mockImplementation(sent)
  const result = await request({ action: 'inspect' })
  const config = (await result.json()) as { zone: string; pin: string }
  expect(config.zone).toBe('Asia/Tokyo')
  pin = config.pin
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})
it('rejects untrusted envelopes before claiming', async () => {
  expect((await request('', {}, url, 'OPTIONS')).status).toBe(204)
  for (const res of [
    await request(body(), { Origin: 'https://other.invalid' }),
    await request(body(), { Authorization: 'Bearer g2rm_' + 'a'.repeat(43) }),
    await request(body(), { Cookie: 'a=b' }),
    await request(body(), {}, url + '?a'),
    await request({ ...body(), to: 'other@example.invalid' }),
    await request(new URLSearchParams(body()) + '&day=2031-04-02'),
    ...(await Promise.all(
      [
        'not json',
        '[]'.repeat(9000),
        ...[[text + '\n'], ['g2dg_' + 'b'.repeat(43)], ['語'.repeat(81)], Array(6).fill(text)].map((a) =>
          JSON.stringify(a),
        ),
      ].map((items) => request({ ...body(), items })),
    )),
  ])
    expect(res.ok).toBe(false)
  expect(sent).not.toHaveBeenCalled()
  expect(await state()).toBe('accepted')
})
it('pins the destination and checks date and freshness', async () => {
  for (const patch of [
    { pin: btoa('z'.repeat(32)) },
    { day: '2031-04-01' },
    { issued: String(start - 60001) },
    { issued: String(start + 60001) },
  ]) {
    expect(await (await request({ ...body(), ...patch })).json()).toEqual({ state: 'expired' })
  }
  expect(await state(start - 10800001)).toBe('expired')
  expect(await state(start - 10800000)).toBe('accepted')
  expect(await state(start + 10800000)).toBe('expired')
  expect(await state(start + 86400000)).toBe('accepted')
})
it('claims once before concurrent requests even after uncertain handoff', async () => {
  sent.mockRejectedValueOnce(Error('private'))
  expect((await Promise.all([state(), state()])).sort()).toEqual(['blocked', 'unknown'])
  expect(await state()).toBe('blocked')
  expect(sent).toHaveBeenCalledOnce()
  const rows = await runInDurableObject(env.QUEUE.getByName('owner'), (_, ctx) =>
    ctx.storage.sql.exec('SELECT * FROM claim').toArray(),
  )
  expect(rows).toEqual([{ id: 1, day: '2031-04-02', at_ms: start }])
})
it('uses only the fixed plaintext owner binding', async () => {
  const send = vi.fn().mockResolvedValue({})
  await deliver({ ...env, MAIL: { send } }, { ...body(), action: 'deliver', partial: 'yes', items: [text] })
  expect(send).toHaveBeenCalledWith({
    from: env.MAIL_FROM,
    to: env.MAIL_TO,
    subject: '朝の確認事項',
    text: expect.stringContaining(text),
  })
})

it('keeps the interval barrier after a zone change and rejects clock rollback', async () => {
  expect(await state()).toBe('accepted')
  const queue = env.QUEUE.getByName('owner')
  await runInDurableObject(queue, (_, ctx) => {
    ctx.storage.sql.exec('UPDATE claim SET at_ms=?', start + 7 * 3600000)
  })
  expect(await state(start + 86400000)).toBe('blocked')
  expect(await state(start - 86400000)).toBe('blocked')
  expect(await state(start + 25 * 3600000)).toBe('accepted')
})

it('rejects noncanonical keys and malformed percent encoding before claiming', async () => {
  const bad = { ...env, MAIL_KEY: 'g2dg_' + 'a'.repeat(43) }
  expect((await request(body(), { Authorization: 'Bearer ' + bad.MAIL_KEY }, url, 'POST', bad)).ok).toBe(false)
  const fields = new URLSearchParams(body())
  fields.delete('items')
  expect((await request(fields + '&items=%5B%22%FF%22%5D')).ok).toBe(false)
  expect(await state()).toBe('accepted')
})
it('reports uncertainty when the queue response is lost after handoff', async () => {
  const original = DigestQueue.prototype.fetch
  vi.spyOn(DigestQueue.prototype, 'fetch').mockImplementationOnce(async function (this: DigestQueue, req) {
    await original.call(this, req)
    return new Response('broken')
  })
  expect(await state()).toBe('unknown')
  expect(await state()).toBe('blocked')
  expect(sent).toHaveBeenCalledOnce()
})
