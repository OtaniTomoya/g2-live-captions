import { reset, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env as bindings } from 'cloudflare:workers'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import worker, { deliver, type Env, ReminderQueue } from '../../worker/reminder'

const env = bindings as unknown as { QUEUE: DurableObjectNamespace } & Env
const start = Date.UTC(2031, 3, 2)
const base = { generation: 'b'.repeat(32), id: 'c'.repeat(32) }
const registration = {
  ...base,
  action: 'register',
  at: String(start + 90000),
  issued: String(start),
  title: '図書館に返却',
}
const url = 'https://notice.invalid/reminders'
let ip = 0
function request(
  body: Record<string, string> | string,
  options: Record<string, string> = {},
  target = url,
  method = 'POST',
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
    env,
  )
}
async function state(cmd: Record<string, string>) {
  const result = await request(cmd)
  expect(result.status).toBe(200)
  const value = await result.text()
  expect(value).not.toContain(registration.title)
  return JSON.parse(value).state
}
const queue = () => env.QUEUE.getByName('owner')
const alarm = () => runDurableObjectAlarm(queue())
const rows = () => runInDurableObject(queue(), (_, ctx) => ctx.storage.sql.exec('SELECT * FROM jobs').toArray())
const sent = vi.fn<ReminderQueue['send']>()
beforeEach(async () => {
  await reset()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(start)
  sent.mockReset().mockResolvedValue(undefined)
  vi.spyOn(ReminderQueue.prototype, 'send').mockImplementation(sent)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('restricts origin, method, identity and fields before reservation', async () => {
  const pre = await request('', {}, url, 'OPTIONS')
  expect(pre.status).toBe(204)
  expect(pre.headers.get('Access-Control-Allow-Origin')).toBe(env.APP_ORIGIN)
  for (const res of [
    await request(registration, { Origin: 'https://other.invalid' }),
    await request(registration, { Authorization: 'Bearer g2rm_' + 'b'.repeat(43) }),
    await request(registration, { Cookie: 'a=b' }),
    await request(registration, {}, url + '?test'),
    await request(registration, {}, url, 'PUT'),
    await request({ ...registration, to: 'other@example.invalid' }),
    await request({ ...registration, title: 'x\ny' }),
    await request({ ...registration, title: 'あ'.repeat(81) }),
    await request({ ...registration, title: env.MAIL_KEY }),
    await request('a'.repeat(18000)),
    await request(new URLSearchParams(registration) + '&action=erase'),
  ]) {
    expect(res.ok).toBe(false)
    expect(await res.text()).not.toContain(env.MAIL_KEY)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
  }
  expect(await state({ ...base, action: 'status' })).toBe('missing')
})
it.each(['accepted', 'unknown'])('claims once across duplicate requests and retries (%s)', async (result) => {
  if (result === 'unknown') sent.mockRejectedValueOnce(new Error())
  expect(await state(registration)).toBe('waiting')
  expect(await state(registration)).toBe('waiting')
  vi.setSystemTime(start + 149999)
  expect(await alarm()).toBe(true)
  expect(sent).not.toHaveBeenCalled()
  vi.setSystemTime(start + 150000)
  expect(await alarm()).toBe(true)
  expect(sent).toHaveBeenCalledWith(registration.title)
  expect(await rows()).toMatchObject([{ title: null, state: result }])
  expect(await state({ ...base, action: 'cancel' })).toBe(result)
  expect(await state(registration)).toBe(result)
  await alarm()
  expect(sent).toHaveBeenCalledOnce()
  vi.setSystemTime(start + 150000 + 86400000)
  await alarm()
  expect(await rows()).toEqual([])
})
it.each(['cancel', 'erase'])('prevents resurrection after %s in either order', async (action) => {
  const revoke = action === 'cancel' ? { action, ...base } : { action, generation: base.generation }
  const status = action === 'cancel' ? 'missing' : 'erased'
  expect(await state(revoke)).toBe(status)
  const late = { ...registration, at: String(start + 300000), issued: String(start + 60000) }
  vi.setSystemTime(start + 120000)
  expect(await state(late)).toBe(status)
  vi.setSystemTime(start + 121000)
  expect(await state(late)).toBe('invalid')
  expect(await state({ ...late, issued: String(Date.now()) })).toBe('waiting')
  expect(await state(revoke)).toBe(action === 'cancel' ? 'cancelled' : status)
  expect(JSON.stringify(await rows())).not.toContain(registration.title)
  vi.setSystemTime(start + 360000)
  await alarm()
  expect(sent).not.toHaveBeenCalled()
})
it('does not send after configuration changes or late wake', async () => {
  await state(registration)
  await state({ ...registration, id: 'd'.repeat(32) })
  await runInDurableObject(queue(), (_, ctx) => {
    ctx.storage.sql.exec("UPDATE jobs SET config='stale' WHERE id LIKE 'c%'")
  })
  vi.setSystemTime(start + 150000)
  await alarm()
  expect(await state({ ...base, action: 'status' })).toBe('disabled')
  vi.setSystemTime(start + 150000 + 3600001)
  await alarm()
  expect(await state({ ...base, id: 'd'.repeat(32), action: 'status' })).toBe('expired')
  expect(sent).not.toHaveBeenCalled()
})
it('bounds the rolling allowance even across erase and device generations', async () => {
  for (let i = 0; i < 50; i++)
    expect(await state({ ...registration, id: i.toString(16).padStart(32, '0') })).toBe('waiting')
  await state({ action: 'erase', generation: base.generation })
  expect(await rows()).toEqual([])
  expect(await state({ ...registration, generation: 'd'.repeat(32) })).toBe('limit')
})
it('hands off only plain text to the configured recipient', async () => {
  const send = vi.fn().mockResolvedValue({ messageId: 'synthetic' })
  await deliver({ ...env, MAIL: { send } }, '資料を提出')
  expect(send.mock.calls).toEqual([
    [{ to: 'owner@example.invalid', from: 'sender@example.invalid', subject: '時刻指定の通知', text: '資料を提出' }],
  ])
})
it('schedules the earliest first and leaves the next alarm armed', async () => {
  expect(await state(registration)).toBe('waiting')
  expect(await state({ ...registration, id: 'd'.repeat(32), at: String(start + 1000), title: '先' })).toBe('waiting')
  const next = () => runInDurableObject(queue(), (_, ctx) => ctx.storage.getAlarm())
  expect(await next()).toBe(start + 61000)
  vi.setSystemTime(start + 61000)
  await alarm()
  expect(sent.mock.calls).toEqual([['先']])
  expect(await next()).toBe(start + 150000)
  vi.setSystemTime(start + 150000)
  await alarm()
  expect(sent.mock.calls).toEqual([['先'], [registration.title]])
  expect(await state({ action: 'erase', generation: base.generation })).toBe('late')
  expect(await rows()).toEqual([])
})
it('rejects stale and overly distant schedules without spending quota', async () => {
  for (const at of [start - 1, start, start + 365 * 86400000 + 1])
    expect(await state({ ...registration, at: String(at) })).toBe('invalid')
  expect(await state({ ...registration, issued: String(start + 60001) })).toBe('invalid')
  expect(await rows()).toEqual([])
})
it.each([{ MAIL_TO: 'second@example.invalid' }, { MAIL_KEY: 'g2rm_' + 'z'.repeat(43) }])(
  'rejects version skew between authentication and queue',
  async (patch) => {
    const previous = { ...env, ...patch }
    const response = await worker.fetch(
      new Request(url, {
        method: 'POST',
        headers: {
          Origin: env.APP_ORIGIN,
          'CF-Connecting-IP': '192.0.2.252',
          Authorization: 'Bearer ' + previous.MAIL_KEY,
        },
        body: new URLSearchParams(registration),
      }),
      previous,
    )
    expect(response.status).toBe(503)
    expect(await rows()).toEqual([])
  },
)
it('preserves late erase on retries', async () => {
  await state(registration)
  vi.setSystemTime(start + 150000)
  const erase = { action: 'erase', generation: base.generation }
  const results: string[] = []
  sent.mockImplementationOnce(async () => {
    results.push(await state(erase), await state(erase))
  })
  await alarm()
  expect(results).toEqual(['late', 'late'])
  expect(sent).toHaveBeenCalledOnce()
  expect(await state(erase)).toBe('late')
  expect(await rows()).toEqual([])
})
it('cannot confirm cancellation of a forgotten handoff', async () => {
  await state(registration)
  vi.setSystemTime(start + 150000)
  await alarm()
  vi.setSystemTime(start + 150000 + 86400000)
  for (let n = 0; n < 2; n++) expect(await state({ ...base, action: 'cancel' })).toBe('missing')
})
it('reclaims capacity after rotation without waiting for the original due date', async () => {
  for (let i = 0; i < 50; i++)
    expect(
      await state({ ...registration, at: String(start + 10 * 86400000), id: i.toString(16).padStart(32, '0') }),
    ).toBe('waiting')
  await runInDurableObject(queue(), (_, ctx) => {
    ctx.storage.sql.exec("UPDATE jobs SET config='old'")
  })
  vi.setSystemTime(start + 86400000)
  expect(
    await state({ ...registration, issued: String(Date.now()), at: String(Date.now() + 90000), title: '別件' }),
  ).toBe('waiting')
  expect(JSON.stringify(await rows())).not.toContain(registration.title)
})
