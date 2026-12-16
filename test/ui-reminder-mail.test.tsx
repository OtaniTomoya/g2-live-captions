// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { parseSettings, withoutKeys } from '../src/config'
import { CALENDAR_WORKERS, calendarOrigin, REMINDER_WORKERS, reminderOrigin } from '../src/providers'
import { booking, mailId } from '../src/reminder-mail'
import { $, click, configured, harness, input, settle, top } from './helpers/ui'

const origin = 'https://notify.invalid'
const workers = REMINDER_WORKERS as Set<string>
const mail = { origin, generation: mailId(), apiKey: 'g2rm_' + 'b'.repeat(43) }
const send = vi.fn<typeof fetch>()
const reply = (state: string) => Response.json({ state })
const active = () => true
const actions = () => send.mock.calls.map(([, i]) => (i!.body as URLSearchParams).get('action'))
beforeEach(() => {
  workers.add(origin)
  vi.stubGlobal('origin', 'https://phone.invalid')
  vi.stubGlobal('fetch', send.mockReset())
})
afterEach(() => {
  workers.clear()
  ;(CALENDAR_WORKERS as Set<string>).delete(origin)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
async function setup(saved = true) {
  const h = await harness(configured({ mail: saved ? mail : null }))
  const row = { id: 'one', title: '持ち物', at: Date.now() + 300000 }
  await h.db.reminders.add(row)
  h.env.nav.selectTab('today')
  await vi.waitFor(() => expect(top().textContent).toContain('持ち物'))
  return { ...h, row }
}
it('binds to one distinct private service and strips keys on export', () => {
  expect(reminderOrigin()).toBe(origin)
  expect(withoutKeys(configured({ mail })).mail).toBeNull()
  expect(parseSettings(JSON.stringify(configured({ mail: { ...mail, apiKey: 'bad' } }))).mail).toBeNull()
  ;(CALENDAR_WORKERS as Set<string>).add(origin)
  expect(calendarOrigin()).toBeUndefined()
  expect(reminderOrigin()).toBeUndefined()
  workers.clear()
  for (const bad of [
    'https://phone.invalid',
    'https://api.openai.com:8443',
    'http://other.invalid',
    'https://notify.invalid.',
  ]) {
    workers.add(bad)
    expect(reminderOrigin()).toBeUndefined()
    workers.clear()
  }
})
it('saves locally, requires confirmation and cancels on confirmed display only', async () => {
  const h = await setup(false)
  await input($('[data-testid=mail-key]'), mail.apiKey)
  await click($('[data-testid=mail-connect]'))
  await vi.waitFor(() => expect(top().textContent).toContain('メールも予約'))
  h.overlays.confirmAnswers.push(false)
  await click($('[data-testid=mail-register]'))
  expect(send).not.toHaveBeenCalled()
  send.mockResolvedValueOnce(reply('waiting')).mockResolvedValueOnce(reply('cancelled'))
  await click($('[data-testid=mail-register]'))
  await vi.waitFor(() => expect(top().textContent).toContain('予約済み'))
  expect(actions()).toEqual(['register'])
  const [url, init] = send.mock.calls[0]!
  expect(url).toBe(origin + '/reminders')
  expect(init).toMatchObject({
    method: 'POST',
    credentials: 'omit',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + mail.apiKey },
  })
  expect(Object.fromEntries(init!.body as URLSearchParams)).toEqual({
    action: 'register',
    id: expect.stringMatching(/^[a-f0-9]{32}$/),
    generation: h.store.get().settings.mail?.generation,
    title: h.row.title,
    at: String(h.row.at),
    issued: expect.any(String),
  })
  expect(JSON.stringify(await h.db.reminders.toArray())).not.toContain(mail.apiKey)
  await h.db.reminders.update('one', { shown: true })
  await vi.waitFor(() => expect(top().textContent).toContain('取消済み'))
  expect(actions()).toEqual(['register', 'cancel'])
})
it('does not retry a lost registration or treat missing status as cancelled', async () => {
  const h = await setup()
  send
    .mockRejectedValueOnce(new Error(mail.apiKey))
    .mockResolvedValueOnce(reply('missing'))
    .mockResolvedValueOnce(reply('missing'))
  await click($('[data-testid=mail-register]'))
  await vi.waitFor(() => expect(actions()).toEqual(['register']))
  await settle()
  await click($('[data-testid=mail-status]'))
  await vi.waitFor(() => expect(h.overlays.toasts.at(-1)?.message).toContain('記録なし'))
  await click($('[data-testid=remove-reminder]'))
  await vi.waitFor(async () => expect(await h.db.reminders.count()).toBe(0))
  expect(actions()).toEqual(['register', 'status', 'cancel'])
  expect(JSON.stringify(h.overlays.toasts)).not.toContain(mail.apiKey)
})
it('keeps cancellation after a late register response', async () => {
  const { env, row, db } = await setup()
  const delayed = defer<Response>()
  send.mockReturnValueOnce(delayed.promise).mockResolvedValueOnce(reply('cancelled'))
  const posting = booking(env, row, 'register', active)
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
  await booking(env, (await db.reminders.get(row.id))!, 'cancel', active)
  delayed.resolve(reply('waiting'))
  await posting
  expect((await db.reminders.get(row.id))?.mail?.state).toBe('cancelled')
})
it('does not register after a settings or screen change during verification', async () => {
  const { env, row, db } = await setup()
  const delay = defer<boolean>()
  vi.spyOn(env.store, 'verifyMail').mockReturnValueOnce(delay.promise)
  const posting = booking(env, row, 'register', active)
  await env.store.update((s) => ({ ...s, privateMode: true }))
  delay.resolve(true)
  await posting
  expect(send).not.toHaveBeenCalled()
  expect((await db.reminders.get(row.id))?.mail).toBeUndefined()
})
it('finishes Delete All offline and warns about remote fallback', async () => {
  const h = await setup()
  send.mockRejectedValueOnce(new Error(mail.apiKey))
  await h.env.deleteAll()
  await settle()
  expect(actions()).toEqual(['erase'])
  expect(h.store.get().settings.mail).toBeNull()
  expect(await h.db.reminders.count()).toBe(0)
  expect(h.overlays.toasts.at(-1)?.message).toContain('配信元')
})
function defer<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

it('preserves reservation controls for stored titles with repeated spaces', async () => {
  const h = await setup()
  await h.db.reminders.update('one', { title: '資料  確認' })
  await vi.waitFor(() => expect(top().textContent).toContain('資料 確認'))
  expect(top().textContent).toContain('メールも予約')
})
it('reflects generation erasure on old reminders', async () => {
  const h = await setup()
  send.mockResolvedValueOnce(reply('waiting')).mockResolvedValueOnce(reply('erased'))
  await booking(h.env, h.row, 'register', active)
  await click($('[data-testid=mail-connect]'))
  await vi.waitFor(() => expect(top().textContent).toContain('予約を消去済み'))
})
it('keeps disconnect failure visible across Delete All', async () => {
  const h = await setup()
  const gate = defer<Response>()
  send.mockReturnValueOnce(gate.promise)
  await click($('[data-testid=mail-connect]'))
  await vi.waitFor(() => expect(actions()).toEqual(['erase']))
  const wipe = h.env.deleteAll()
  gate.resolve(new Response(null, { status: 503 }))
  await wipe
  await settle()
  expect(h.overlays.toasts.at(-1)?.message).toContain('配信元')
  expect(send).toHaveBeenCalledOnce()
})
it('never offers mail in demo mode', async () => {
  const h = await harness()
  vi.spyOn(h.controller, 'demo', 'get').mockReturnValue(true)
  h.env.nav.selectTab('today')
  await settle()
  expect(top().textContent).toContain('時刻指定の通知')
  expect(top().textContent).not.toContain('専用キー')
})
it('finishes a committed cancel after leaving the screen', async () => {
  const h = await setup()
  send.mockResolvedValueOnce(reply('waiting')).mockResolvedValueOnce(reply('cancelled'))
  await booking(h.env, h.row, 'register', active)
  const row = (await h.db.reminders.get('one'))!
  let visible = true
  h.db.reminders.hook('updating', () => {
    visible = false
  })
  await booking(h.env, row, 'cancel', () => visible)
  expect(actions()).toEqual(['register', 'cancel'])
})
it('prevents reconnection while an earlier disconnect is running after reopening Today', async () => {
  const h = await setup()
  const gate = defer<Response>()
  send.mockReturnValueOnce(gate.promise)
  await click($('[data-testid=mail-connect]'))
  await vi.waitFor(() => expect(actions()).toEqual(['erase']))
  await click($('[data-testid=add-task]'))
  await click(
    Array.from(top().querySelectorAll<HTMLElement>('ion-button')).find(
      (el) => el.textContent?.trim() === 'キャンセル',
    )!,
  )
  await vi.waitFor(() => expect(top().textContent).toContain('専用キーを保存'))
  await input($('[data-testid=mail-key]'), mail.apiKey)
  await click($('[data-testid=mail-connect]'))
  gate.resolve(reply('erased'))
  await settle()
  expect(h.store.get().settings.mail).toBeNull()
})
