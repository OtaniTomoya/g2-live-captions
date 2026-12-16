// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { render } from 'preact'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Agenda } from '../src/agenda'
import { CALENDAR_SCOPE } from '../src/calendar'
import { calendarClient } from '../src/calendar-connection'
import { newResetId, SETTINGS_STORAGE_KEY } from '../src/config'
import { CALENDAR_WORKERS } from '../src/providers'
import { $, click, configured, harness, settle, top } from './helpers/ui'

const origin = 'https://service.invalid'
const workers = CALENDAR_WORKERS as Set<string>
const envelope = 'A'.repeat(16) + '.' + 'b'.repeat(32)
const record = { origin, envelope, generation: newResetId() }
const token = { access: 'access-fixture', scope: CALENDAR_SCOPE, envelope, expiresIn: 60 }
const response = (value: unknown) => new Response(JSON.stringify(value))
const send = vi.fn<typeof fetch>()
const base = new Date(2026, 11, 31, 10).getTime()
const event = {
  summary: '企画会議',
  location: '会議室',
  description: '非表示の説明',
  attendees: [{ displayName: '参加者例' }],
  start: { dateTime: new Date(base + 600000).toISOString() },
  end: { dateTime: new Date(base + 1200000).toISOString() },
}
let now = base
let agenda: Agenda
let h: Awaited<ReturnType<typeof harness>>
beforeEach(() => {
  workers.add(origin)
  vi.stubGlobal('origin', 'https://app.invalid')
  vi.stubGlobal('fetch', send.mockReset())
  now = base
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  agenda = new Agenda()
})
afterEach(async () => {
  render(null, h.root)
  await h.db.delete()
  workers.delete(origin)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
async function open(saved = true) {
  h = await harness(configured({ calendar: saved ? record : null }), '9.9.9', agenda)
  h.env.nav.selectTab('today')
  await settle()
}
const wake = () => window.dispatchEvent(new Event('pageshow'))
const refresh = () => click($('[data-testid="agenda-refresh"]'))
it('reads only primary, keeps attendee names off screen and out of storage and observes start/end boundaries', async () => {
  send
    .mockResolvedValueOnce(response(token))
    .mockResolvedValueOnce(
      response({ items: [event, { summary: '新年', start: { date: '2027-01-01' }, end: { date: '2027-01-03' } }] }),
    )
  await open()
  expect(send).toHaveBeenCalledTimes(2)
  expect(send.mock.calls[0]?.[0]).toBe(origin + '/refresh')
  expect(String(send.mock.calls[1]?.[0])).toMatch(
    /^https:\/\/www\.googleapis\.com\/calendar\/v3\/calendars\/primary\/events\?/,
  )
  expect(top().textContent).toContain('次の予定')
  expect(top().textContent).toContain('参加者 1人')
  expect(top().textContent).not.toMatch(/参加者例|非表示の説明/)
  expect(JSON.stringify(h.kv.data)).not.toMatch(/企画会議|参加者例|非表示の説明/)
  expect(agenda.context()).toBe('企画会議\n非表示の説明\n参加者例')
  now += 600000
  wake()
  await settle()
  expect(top().textContent).toContain('開催中')
  now += 600000
  wake()
  await settle()
  expect(agenda.context()).toBe('')
  expect($('[data-testid="agenda-next"]').textContent).toMatch(/明日〜1[/]2.*終日新年/)
  expect(send).toHaveBeenCalledTimes(2)
})
it('uses the newly paired token after the finish lock clears', async () => {
  await open(false)
  expect(send).not.toHaveBeenCalled()
  send
    .mockResolvedValueOnce(response({ code: 'A'.repeat(12), expires: now + 300000 }))
    .mockResolvedValueOnce(response(token))
    .mockResolvedValueOnce(response({ items: [] }))
  const c = calendarClient(h.env.store)
  const signal = new AbortController().signal
  await c.begin(signal)
  await c.finish('BBBBBBBB', signal, () => {})
  expect(h.env.store.get().settings.calendar).toBeTruthy()
  expect(agenda.snapshot().phase).not.toBe('off')
  await settle()
  expect(agenda.snapshot().phase).toBe('ready')
  await vi.waitFor(() => expect(top().textContent).toContain('これからの予定はありません'))
  expect(send).toHaveBeenCalledTimes(3)
})
it.each([401, 403, 500])('drops stale context on a failed refresh %i', async (status) => {
  send
    .mockResolvedValueOnce(response(token))
    .mockResolvedValueOnce(response({ items: [event] }))
    .mockResolvedValueOnce(new Response('', { status }))
  await open()
  expect(agenda.context()).toContain('企画会議')
  await refresh()
  expect(agenda.context()).toBe('')
  expect(top().textContent).toContain(status === 500 ? '取得できません' : '認証に失敗')
  expect(top().textContent).not.toContain('企画会議')
  expect(send).toHaveBeenCalledTimes(3)
})
it.each(['hide', 'exit', 'erase', 'generation', 'disconnect', 'unmount', 'day', 'rollback'])(
  'rejects a late page on %s',
  async (reason) => {
    let finish!: (r: Response) => void
    send.mockResolvedValueOnce(response(token)).mockReturnValueOnce(
      new Promise<Response>((r) => {
        finish = r
      }),
    )
    await open()
    expect(top().textContent).toContain('読み込んでいます')
    expect(agenda.context()).toBe('')
    void agenda.refresh()
    expect(send).toHaveBeenCalledTimes(2)
    const signal = send.mock.calls[1]?.[1]?.signal
    if (reason === 'exit') {
      const exit = new AbortController()
      Object.defineProperty(h.controller, 'historySignal', { value: exit.signal })
      window.dispatchEvent(new Event('pagehide'))
      send.mockReturnValueOnce(
        new Promise<Response>((r) => {
          finish = r
        }),
      )
      wake()
      await settle()
      const pending = send.mock.calls[2]?.[1]?.signal
      exit.abort()
      expect(pending?.aborted).toBe(true)
      await h.store.update((s) => ({ ...s }))
    } else if (reason === 'hide') window.dispatchEvent(new Event('pagehide'))
    else if (reason === 'erase') await h.env.deleteAll()
    else if (reason === 'generation')
      await h.store.update((s) => ({ ...s, calendar: { ...record, generation: newResetId() } }))
    else if (reason === 'disconnect') void calendarClient(h.env.store).disconnect()
    else if (reason === 'unmount') render(null, h.root)
    else now += reason === 'day' ? 86400000 : -1
    if (!['day', 'rollback'].includes(reason)) expect(signal?.aborted).toBe(true)
    finish(response({ items: [event], nextPageToken: 'later' }))
    await settle()
    expect(agenda.context()).toBe('')
    expect(send.mock.calls.filter(([url]) => String(url).includes('googleapis'))).toHaveLength(
      reason === 'exit' ? 2 : 1,
    )
  },
)
it.each([false, true])('verifies persisted binding after a failed removal (written %s)', async (written) => {
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(response({ items: [event] }))
  await open()
  const set = h.kv.set
  h.kv.set = async (k, v) => {
    if (written) await set(k, v)
    return false
  }
  const removing = calendarClient(h.env.store).disconnect()
  expect(agenda.context()).toBe('')
  await expect(removing).rejects.toThrow()
  h.kv.set = set
  expect(JSON.parse(h.kv.data[SETTINGS_STORAGE_KEY]!).calendar === null).toBe(written)
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(response({ items: [event] }))
  await refresh()
  expect(send).toHaveBeenCalledTimes(written ? 2 : 4)
  expect(agenda.context().includes('企画会議')).toBe(!written)
})
it('keeps an observed rollback invalid even if the clock catches up', async () => {
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(response({ items: [event] }))
  await open()
  expect(agenda.context()).toContain('企画会議')
  now--
  expect(agenda.snapshot().events).toHaveLength(0)
  now++
  expect(agenda.context()).toBe('')
})
it('limits the initial list and shows the remaining events on demand', async () => {
  send
    .mockResolvedValueOnce(response(token))
    .mockResolvedValueOnce(
      response({ items: Array.from({ length: 26 }, (_, i) => ({ ...event, summary: '予定番号' + i })) }),
    )
  await open()
  expect(top().textContent).not.toContain('予定番号25')
  await click($('[data-testid="agenda"] ion-accordion ion-button'))
  expect(top().textContent).toContain('予定番号25')
})
it('does not send a request for an unavailable worker', async () => {
  workers.clear()
  await open()
  expect(send).not.toHaveBeenCalled()
  expect(agenda.snapshot().phase).toBe('off')
})
