// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { render } from 'preact'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Agenda } from '../src/agenda'
import { CALENDAR_SCOPE } from '../src/calendar'
import { calendarClient } from '../src/calendar-connection'
import { newResetId, SETTINGS_STORAGE_KEY } from '../src/config'
import { CALENDAR_WORKERS } from '../src/providers'
import { createTask } from '../src/tasks'
import { $, click, configured, harness, input, settle, top } from './helpers/ui'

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
it('aborts a renewal on pagehide before it can rotate storage or read events', async () => {
  let finish!: (r: Response) => void
  send.mockReturnValueOnce(
    new Promise<Response>((r) => {
      finish = r
    }),
  )
  await open()
  expect(send).toHaveBeenCalledOnce()
  window.dispatchEvent(new Event('pagehide'))
  finish(response({ ...token, envelope: 'B'.repeat(16) + '.' + 'c'.repeat(32) }))
  await settle()
  expect(send.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  expect(h.env.store.get().settings.calendar?.envelope).toBe(envelope)
  expect(send).toHaveBeenCalledOnce()
})
it('does not diagnose a failed credential refresh as a known authorization denial', async () => {
  send.mockRejectedValueOnce(new TypeError())
  await open()
  expect(top().textContent).toContain('通信環境')
})
it('renews a rejected access token only on explicit retry', async () => {
  send
    .mockResolvedValueOnce(response(token))
    .mockResolvedValueOnce(new Response('', { status: 401 }))
    .mockResolvedValueOnce(response(token))
    .mockResolvedValueOnce(response({ items: [] }))
  await open()
  expect(send).toHaveBeenCalledTimes(2)
  await refresh()
  expect(send.mock.calls[2]?.[0]).toBe(origin + '/refresh')
  expect(agenda.snapshot().phase).toBe('ready')
})
it('keeps a pairing committed during host exit without starting a read afterwards', async () => {
  await open(false)
  let exit = new AbortController()
  Object.defineProperty(h.controller, 'historySignal', { get: () => exit.signal })
  const c = calendarClient(h.env.store)
  send
    .mockResolvedValueOnce(response({ code: 'A'.repeat(12), expires: now + 300000 }))
    .mockResolvedValueOnce(response(token))
  const signal = new AbortController().signal
  await c.begin(signal)
  const save = h.kv.set
  h.kv.set = async (k, v) => {
    exit.abort()
    exit = new AbortController()
    return save(k, v)
  }
  window.dispatchEvent(new Event('pagehide'))
  wake()
  await c.finish('BBBBBBBB', signal, () => {})
  await settle()
  expect(h.env.store.get().settings.calendar).toBeTruthy()
  expect(send).toHaveBeenCalledTimes(2)
  expect(agenda.snapshot().phase).toBe('stopped')
})
it.each([true, false])('rejects a response at token expiry before applying or paging (more %s)', async (more) => {
  send.mockResolvedValueOnce(response({ ...token, expiresIn: 1 })).mockImplementationOnce(async () => {
    now += 1000
    return response({ items: [event], ...(more ? { nextPageToken: 'late' } : {}) })
  })
  await open()
  expect(send).toHaveBeenCalledTimes(2)
  expect(agenda.snapshot().phase).toBe('renewal')
  expect(agenda.context()).toBe('')
})
it.each([false, true])('waits for an interrupted renewal save on return (already written %s)', async (written) => {
  const rotated = 'B'.repeat(16) + '.' + 'c'.repeat(32)
  let release!: () => void
  const gate = new Promise<void>((r) => {
    release = r
  })
  let started = false
  send
    .mockImplementationOnce(async () => {
      const save = h.kv.set
      h.kv.set = async (k, v) => {
        h.kv.set = save
        if (written) await save(k, v)
        started = true
        await gate
        return written || save(k, v)
      }
      return response({ ...token, envelope: rotated })
    })
    .mockResolvedValueOnce(response(token))
    .mockResolvedValueOnce(response({ items: [event] }))
  await open(false)
  await h.store.update((s) => ({ ...s, calendar: record }))
  await settle()
  expect(started).toBe(true)
  window.dispatchEvent(new Event('pagehide'))
  wake()
  await settle()
  expect(send).toHaveBeenCalledTimes(1)
  release()
  await settle(16)
  expect(agenda.snapshot().phase).toBe('ready')
  expect(String(send.mock.calls[1]?.[1]?.body)).toContain(rotated)
  expect(agenda.context()).toContain('企画会議')
})
it('keeps an unsent chat draft across automatic calendar renewal but clears it on a destination change', async () => {
  let complete!: (r: Response) => void
  send
    .mockReturnValueOnce(
      new Promise<Response>((r) => {
        complete = r
      }),
    )
    .mockResolvedValueOnce(response({ items: [event] }))
  await open()
  h.env.nav.selectTab('ask')
  await settle()
  await click($('[data-testid=chat-open]'))
  const field = () => $('[data-testid=chat-input]') as HTMLIonTextareaElement
  await input(field(), '書きかけの質問')
  expect(field().value).toBe('書きかけの質問')
  complete(response({ ...token, envelope: envelope + 'cccc' }))
  await settle(16)
  expect(agenda.snapshot().phase).toBe('ready')
  expect(h.store.get().settings.calendar?.envelope).toBe(envelope + 'cccc')
  expect(field().value).toBe('書きかけの質問')
  await h.store.update((s) => ({ ...s, llmProviders: s.llmProviders.map((r) => ({ ...r, model: 'other' })) }))
  await settle()
  expect(field().value).toBe('')
})
it.each(['summary', 'location', 'description', 'attendee'])(
  'keeps a stored credential out of calendar %s',
  async (field) => {
    const key = configured().sttProviders[0]!.endpoint.apiKey
    const item =
      field === 'attendee' ? { ...event, attendees: [{ displayName: key }] } : { ...event, [field]: '予定 ' + key }
    send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(response({ items: [item] }))
    await open()
    expect(agenda.snapshot().phase).toBe('ready')
    expect(top().textContent).not.toContain(key)
    expect(JSON.stringify(agenda.snapshot().events)).not.toContain(key)
    expect(agenda.context()).not.toContain(key)
  },
)
it('rechecks the agenda after a key change without waiting for a clock tick', async () => {
  const key = 'synthetic-rotation'
  send
    .mockResolvedValueOnce(response(token))
    .mockResolvedValueOnce(
      response({ items: [{ ...event, summary: key, attendees: [...event.attendees, { displayName: key }] }] }),
    )
  await open()
  expect(agenda.context()).toContain(key)
  await h.store.update((s) => ({
    ...s,
    sttProviders: s.sttProviders.map((r) => ({ ...r, endpoint: { ...r.endpoint, apiKey: key } })),
  }))
  await settle()
  expect(agenda.snapshot().events[0]?.summary).toBe('')
  expect(agenda.context()).toBe('非表示の説明\n参加者例')
  expect(top().textContent).not.toContain(key)
  expect(send).toHaveBeenCalledTimes(2)
})
it('checks decoded and unclipped fields for access credentials and keeps safe names', async () => {
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(
    response({
      items: [
        {
          ...event,
          summary: 'access&#45;fixture',
          location: '会'.repeat(497) + token.access,
          description: 'access-\u200bfixture',
        },
      ],
    }),
  )
  await open()
  expect(agenda.snapshot().events[0]).toMatchObject({ summary: '', location: '', description: '', attendeeCount: 1 })
  expect(agenda.context()).toBe('参加者例')
})
it.each([
  ['access-**fixture**', '説明'],
  ['access-', 'fixture'],
])('rejects access material reconstructed in the note from %s', async (summary, description) => {
  send
    .mockResolvedValueOnce(response(token))
    .mockResolvedValueOnce(response({ items: [{ ...event, summary, description }] }))
  await open()
  expect(agenda.snapshot().phase).toBe('ready')
  expect(agenda.context()).toBe('')
})
it('checks the note again if a key change removes an intervening field', async () => {
  const key = 'synthetic-rotation'
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(
    response({
      items: [{ ...event, summary: 'access-', description: key, attendees: [{ displayName: 'fixture' }] }],
    }),
  )
  await open()
  expect(agenda.context()).toContain(key)
  await h.store.update((s) => ({
    ...s,
    sttProviders: s.sttProviders.map((r) => ({ ...r, endpoint: { ...r.endpoint, apiKey: key } })),
  }))
  await settle()
  expect(agenda.context()).toBe('')
})

import type { Gesture } from '../src/glasses/input'
import { calendarColumns, startLayout } from '../src/glasses/layout'
import { fits } from '../src/glasses/text'
import { calendarRange, hours, shiftDay } from '../src/lifecycle/calendar'
import { IdleHub } from '../src/lifecycle/hub'

function tools(style: 'plain' | 'text' | 'cards' = 'text') {
  const hub = new IdleHub(
    h.db,
    () => now,
    () => {},
    true,
    agenda,
  )
  const options = { ...h.store.get().settings.hub, style, tools: ['calendar', 'record'] as const }
  const show = () =>
    hub.frame(
      { layout: startLayout(), images: {}, text: { status: '警告', main: '会話' } },
      { ...options, tools: [...options.tools] },
    )
  const press = (kind: Gesture['kind']) => {
    expect(hub.input({ kind })).toBe('handled')
    return show()
  }
  return { show, press, hub }
}
it.each(['plain', 'cards', 'text'] as const)(
  '§98 navigates %s from NEXT through day, week, month, picker and back',
  async (style) => {
    send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(response({ items: [event] }))
    await open()
    const { show, press, hub } = tools(style)
    try {
      expect(show().text.main).toContain('次 10:10　企画会議')
      press('click')
      await settle()
      expect(show().text.main).toContain('日表示')
      expect(show().text.main).toContain('企画会議')
      expect(press('scrollDown').text.main).toContain('2027年 1/1')
      expect(press('scrollUp').text.main).toContain('2026年 12/31')
      expect(send).toHaveBeenCalledTimes(2)
      send.mockResolvedValueOnce(response({ items: [{ ...event, summary: '週の予定' }] }))
      press('click')
      await vi.waitFor(() => expect(show().text.main).toContain('週の予定'))
      expect(show().text.dow4).toContain('10:10')
      expect(show().text.main).toContain('警告')
      expect(show().layout.boxes).toHaveLength(8)
      expect(show().layout.boxes.filter((b) => b.kind === 'text' && b.capture)).toHaveLength(1)
      for (const role of calendarColumns) for (const l of show().text[role]!.split('\n')) expect(fits(l, 70)).toBe(true)
      const url = new URL(String(send.mock.calls[2]![0]))
      expect(url.pathname).toBe('/calendar/v3/calendars/primary/events')
      expect(url.searchParams.get('fields')).toBe(
        'nextPageToken,items(status,summary,start(date,dateTime),end(date,dateTime))',
      )
      expect(agenda.context()).toBe('企画会議\n非表示の説明\n参加者例')
      send.mockResolvedValueOnce(response({ items: [event] }))
      press('click')
      await vi.waitFor(() => expect(show().text.dow4).toContain('●31・'))
      expect(show().text.dow4!.split('\n')).toHaveLength(7)
      expect(press('longPress').text.main).toContain('表示を選択')
      expect(press('scrollDown').text.main).toContain('● 日表示')
      expect(press('click').text.main).toContain('日表示')
      expect(press('doubleClick').text.main).toContain('次 10:10')
    } finally {
      hub.leave()
    }
  },
)
it('§98 reopens the stored view at today and erases it with the other data', async () => {
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(response({ items: [event] }))
  await open()
  const { show, press, hub } = tools()
  try {
    show()
    press('click')
    await settle()
    press('scrollDown')
    press('click')
    press('doubleClick')
    await settle()
    expect(await h.db.lensPreferences.toArray()).toEqual([{ id: 'calendar', view: 'week' }])
    press('click')
    await settle()
    expect(show().text.main).toContain('12/31(木)　週表示')
    press('doubleClick')
    await h.env.deleteAll()
    expect(await h.db.lensPreferences.count()).toBe(0)
  } finally {
    hub.leave()
  }
})
it.each(['close', 'disconnect', 'refresh', 'hide'])('§98 cancels an obsolete lens period on %s', async (reason) => {
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(response({ items: [event] }))
  await open()
  let finish!: (v: Response) => void
  send.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve
    }),
  )
  const period = calendarRange('month', shiftDay(base, 0))
  expect(agenda.lens(...period).phase).toBe('loading')
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3))
  const signal = send.mock.calls[2]![1]!.signal!
  if (reason === 'close') agenda.closeLens()
  if (reason === 'disconnect')
    void calendarClient(h.env.store)
      .disconnect()
      .catch(() => {})
  if (reason === 'refresh') {
    send.mockResolvedValueOnce(response({ items: [event] }))
    await agenda.refresh()
  }
  if (reason === 'hide') window.dispatchEvent(new Event('pagehide'))
  expect(signal.aborted).toBe(true)
  finish(response({ items: [{ ...event, summary: '古い月' }] }))
  await settle()
  expect(agenda.context()).toBe(reason === 'close' || reason === 'refresh' ? '企画会議\n非表示の説明\n参加者例' : '')
})
it('§98 excludes all-day and adjacent events from the hourly strip', async () => {
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(response({ items: [event] }))
  await open()
  const e = agenda.snapshot().events[0]!
  const start = shiftDay(base, 0)
  const strip = hours(start, [
    e,
    { ...e, allDay: true, start, end: shiftDay(start, 1) },
    { ...e, start: base - 3600000, end: base },
  ])
  expect(strip.replace(/[0-9]/g, '')).toBe('□'.repeat(9) + '■■' + '□'.repeat(13))
  expect(fits(strip, 564)).toBe(true)
  expect(agenda.lens(start, shiftDay(start, 15)).phase).toBe('ready')
  expect(agenda.lens(start, shiftDay(start, 16)).phase).toBe('loading')
  agenda.closeLens()
})
it('§98 shows a manual retry after a failed extra read and keeps the phone usable', async () => {
  send
    .mockResolvedValueOnce(response(token))
    .mockResolvedValueOnce(response({ items: [event] }))
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
  await open()
  const { show, press, hub } = tools()
  try {
    show()
    press('click')
    await settle()
    press('click')
    await vi.waitFor(() => expect(show().text.main).toContain('認証を確認'))
    expect(agenda.context()).toContain('企画会議')
    expect(send).toHaveBeenCalledTimes(3)
    send.mockResolvedValueOnce(response({ items: [] }))
    press('click')
    await vi.waitFor(() => expect(show().text.main).toContain('予定なし'))
    expect(send).toHaveBeenCalledTimes(4)
  } finally {
    hub.leave()
  }
})
it.each([1, 2])('§98 indicates future dates on the hub and filters links in titles on day %s', async (offset) => {
  const at = shiftDay(base, offset)
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(
    response({
      items: [
        {
          summary: '合成 https://example.invalid',
          start: { dateTime: new Date(at).toISOString() },
          end: { dateTime: new Date(at + 60000).toISOString() },
        },
      ],
    }),
  )
  await open()
  const { show, hub } = tools()
  try {
    expect(show().text.main).toContain(offset === 1 ? '明日' : '1/2(土)')
    expect(show().text.main).not.toContain('example')
  } finally {
    hub.leave()
  }
})
it.each(['ht\u200btps', 'ht**tp**s'])('§98 strips a URL after rendering %s', async (scheme) => {
  send
    .mockResolvedValueOnce(response(token))
    .mockResolvedValueOnce(response({ items: [{ ...event, summary: '予定 ' + scheme + '://example.invalid' }] }))
  await open()
  const { show, hub } = tools()
  try {
    expect(show().text.main).not.toContain('example.invalid')
  } finally {
    hub.leave()
  }
})
it('§98 realigns the selected day on a zone change', async () => {
  const previous = process.env.TZ
  process.env.TZ = 'UTC'
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(response({ items: [event] }))
  await open()
  const { show, press, hub } = tools()
  try {
    show()
    press('click')
    await settle()
    expect(show().text.main).toContain('日表示')
    process.env.TZ = 'Asia/Tokyo'
    const at = +new Date(2026, 11, 31, 8)
    send.mockResolvedValueOnce(
      response({
        items: [
          {
            summary: '朝の予定',
            start: { dateTime: new Date(at).toISOString() },
            end: { dateTime: new Date(at + 60000).toISOString() },
          },
        ],
      }),
    )
    wake()
    await settle(16)
    expect(agenda.snapshot().phase).toBe('ready')
    expect(show().text.main).toContain('朝の予定')
    expect(show().text.main).not.toContain('時差変更')
  } finally {
    hub.leave()
    if (previous === undefined) delete process.env.TZ
    else process.env.TZ = previous
  }
})
it.each(['get', 'put'] as const)('§98 keeps preference %s errors visible beside priority status', async (method) => {
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(response({ items: [event] }))
  await open()
  const { show, press, hub } = tools()
  try {
    if (method === 'get') vi.spyOn(h.db.lensPreferences, 'get').mockRejectedValueOnce(new Error())
    else vi.spyOn(h.db.lensPreferences, 'put').mockRejectedValueOnce(new Error())
    show()
    press('click')
    await settle()
    if (method === 'put') {
      press('click')
      await settle()
    }
    expect(show().text.status).toBe('警告')
    expect(show().text.main).toContain(method === 'get' ? '表示設定を読めません' : '表示設定を保存できません')
  } finally {
    hub.leave()
  }
})
it('dismisses Home for one local day without hiding Today or persisting content', async () => {
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(response({ items: [event] }))
  h = await harness(configured({ calendar: record }), '9.9.9', agenda)
  const home = () => top().querySelector('[data-testid="brief-home"]')
  expect(home()?.textContent).toContain('時間指定 1件')
  expect(home()?.textContent).not.toContain('企画会議')
  await click($('[data-testid="brief-dismiss"]'))
  await settle()
  expect(home()).toBeNull()
  h.env.nav.selectTab('today')
  await settle()
  expect($('[data-testid="brief-today"]').textContent).toContain('時間指定 1件')
  h.env.nav.selectTab('home')
  await settle()
  expect(home()).toBeNull()
  expect(JSON.stringify(h.kv.data)).not.toContain('企画会議')
  expect(send).toHaveBeenCalledTimes(2)
  window.dispatchEvent(new Event('pagehide'))
  now = +new Date(2027, 0, 1, 8)
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(response({ items: [] }))
  wake()
  await settle(16)
  expect(home()?.textContent).toContain('時間指定 0件')
})
it('keeps task questions local and does not infer availability from a missing calendar', async () => {
  await open(false)
  const summary = () => $('[data-testid="brief-today"]').textContent
  expect(summary()).toContain('未連携')
  expect(summary()).not.toContain('空き時間')
  await createTask(h.db, { title: '年内に確認', urgent: true, due: '2026-12-31', category: '仕事' }, () => true)
  await settle()
  expect(summary()).toContain('今日期限 1件')
  await click($('[data-testid="brief-urgent"]'))
  await settle()
  expect(summary()).toContain('年内に確認')
  await h.db.tasks.clear()
  await settle()
  expect(summary()).not.toContain('年内に確認')
  expect(send).not.toHaveBeenCalled()
})
it('answers questions about overlaps and gaps in place and forgets them on unlink', async () => {
  const second = {
    ...event,
    start: { dateTime: new Date(base + 900000).toISOString() },
    end: { dateTime: new Date(base + 1800000).toISOString() },
  }
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(response({ items: [event, second] }))
  await open()
  const summary = () => $('[data-testid="brief-today"]').textContent
  await click($('[data-testid="brief-clashes"]'))
  await settle()
  expect(summary()).toContain('10:15〜10:20')
  await click($('[data-testid="brief-gaps"]'))
  await settle()
  expect(summary()).toContain('10:30〜24:00')
  expect(send).toHaveBeenCalledTimes(2)
  await h.store.update((s) => ({ ...s, calendar: null }))
  await settle()
  expect(summary()).toContain('未連携')
  expect(summary()).not.toContain('10:30')
})
it('measures gaps from the input time and narrows appointments without sending the filter', async () => {
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(response({ items: [event] }))
  await open()
  const summary = () => $('[data-testid="brief-today"]').textContent
  await click($('[data-testid="brief-gaps"]'))
  expect(summary()).toContain('10:00〜10:10')
  now += 1000
  await input($('[data-testid="brief-minutes"]'), '１０')
  expect(summary()).not.toContain('〜10:10')
  expect(summary()).toContain('10:20〜24:00')
  await input($('[data-testid="brief-minutes"]'), '-1')
  expect(summary()).toContain('整数')
  await click($('[data-testid="brief-events"]'))
  expect(summary()).toContain('企画会議')
  await input($('[data-testid="brief-title"]'), '別の予定')
  expect(summary()).not.toContain('企画会議')
  expect(send).toHaveBeenCalledTimes(2)
  expect(JSON.stringify(h.kv.data)).not.toContain('別の予定')
})
it('does not turn a failed read into a free day', async () => {
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(new Response(null, { status: 503 }))
  await open()
  const card = $('[data-testid="brief-today"]')
  expect(card.textContent).toContain('予定を確認できません')
  expect(card.textContent).toContain('今日期限 0件')
  expect(card.textContent).not.toContain('空き時間')
})
it('keeps an unsent chat across Home dismissal', async () => {
  await open(false)
  const tab = async (t: 'ask' | 'home') => {
    h.env.nav.selectTab(t)
    await settle()
  }
  await tab('ask')
  await click($('[data-testid=chat-open]'))
  await input($('[data-testid="chat-input"]'), '編集中の質問')
  await tab('home')
  await click($('[data-testid="brief-dismiss"]'))
  await tab('ask')
  expect($('[data-testid="chat-input"]')).toHaveProperty('value', '編集中の質問')
})
it('keeps task narrowing when calendar becomes available', async () => {
  let resolve!: (v: Response) => void
  send.mockResolvedValueOnce(response(token)).mockReturnValueOnce(
    new Promise((r) => {
      resolve = r
    }),
  )
  await open()
  await click($('[data-testid="brief-urgent"]'))
  await input($('[data-testid="brief-title"]'), '年末')
  resolve(response({ items: [event] }))
  await settle(16)
  expect($('[data-testid="brief-title"]')).toHaveProperty('value', '年末')
})
it('keeps gap narrowing when task storage recovers', async () => {
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(response({ items: [event] }))
  await open()
  const deny = vi.spyOn(h.db.tasks, 'toArray').mockRejectedValue(new Error())
  await createTask(h.db, { title: '確認', urgent: true, due: '2026-12-31', category: '仕事' }, () => true)
  await settle(16)
  expect(top().textContent).toContain('やることを読み込めませんでした')
  await click($('[data-testid="brief-gaps"]'))
  await input($('[data-testid="brief-minutes"]'), '30')
  const button = [...top().querySelectorAll<HTMLElement>('ion-button')].find((b) => b.textContent === '再試行')
  if (!button) throw new Error('no retry button')
  deny.mockRestore()
  await click(button)
  await settle(16)
  expect($('[data-testid="brief-today"]').textContent).toContain('今日期限 1件')
  expect($('[data-testid="brief-minutes"]')).toHaveProperty('value', '30')
})
it('shows the calculation time without a calendar', async () => {
  await open(false)
  expect($('[data-testid="brief-today"]').textContent).toContain('10:00現在')
})
it('shows failed dismissal, retries, and clears the preference on full deletion', async () => {
  h = await harness(configured(), '9.9.9', agenda)
  vi.spyOn(h.db.briefPreferences, 'put').mockRejectedValueOnce(new Error())
  await click($('[data-testid="brief-dismiss"]'))
  expect(top().textContent).toContain('閉じた日付を読み書きできません')
  await click($('[data-testid="brief-dismiss"]'))
  expect(await h.db.briefPreferences.toArray()).toEqual([{ id: 'home', day: '2026-12-31' }])
  await h.env.deleteAll()
  expect(await h.db.briefPreferences.count()).toBe(0)
})
it('releases Home task and calendar subscriptions after dismissal', async () => {
  const subscribe = agenda.subscribe
  const off = vi.fn()
  vi.spyOn(agenda, 'subscribe').mockImplementation((fn) => {
    const unsub = subscribe(fn)
    return () => {
      off()
      return unsub()
    }
  })
  h = await harness(configured(), '9.9.9', agenda)
  await click($('[data-testid="brief-dismiss"]'))
  await settle()
  expect(top().querySelector('[data-testid="brief-home"]')).toBeNull()
  const reads = vi.spyOn(h.db.tasks, 'toArray')
  await createTask(h.db, { title: '更新確認', urgent: false, due: '2026-12-31', category: '仕事' }, () => true)
  await settle(16)
  expect(reads).not.toHaveBeenCalled()
  expect(off).toHaveBeenCalled()
})

it.each([10, 180])('publishes at the %i minute threshold across New Year', async (minutes) => {
  const start = +new Date(2027, 0, 1, 0, 5)
  now = start - minutes * 60000 - 12345
  const meeting = {
    ...event,
    start: { dateTime: new Date(start).toISOString() },
    end: { dateTime: new Date(start + 600000).toISOString() },
  }
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(response({ items: [meeting] }))
  await open()
  expect(agenda.snapshot().phase).toBe('ready')
  expect(agenda.snapshot().events[0]?.start).toBe(start)
  expect(send).toHaveBeenCalledTimes(2)
  const spy = vi.spyOn(globalThis, 'setTimeout')
  wake()
  const delays = spy.mock.calls.map((c) => c[1])
  expect(delays).toContain(12345)
})
it('§100 separates a timed meeting from all-day recording context and drops it on disconnect', async () => {
  const allDay = { summary: '休日', start: { date: '2026-12-31' }, end: { date: '2027-01-01' } }
  const overlap = { ...event, summary: '同時刻の予定', start: { dateTime: new Date(base + 660000).toISOString() } }
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(response({ items: [allDay, event, overlap] }))
  await open()
  expect(agenda.context()).toBe('休日')
  const brief = () => $('[data-testid=meeting-brief]').textContent
  expect(brief()).toContain('企画会議')
  expect(brief()).toContain('会議室')
  expect(brief()).toContain('時間が重なる予定 1件')
  expect(brief()).not.toMatch(/参加者例|非表示の説明/)
  now += 600000
  wake()
  await settle()
  expect(brief()).toContain('同時刻の予定')
  h.env.nav.selectTab('home')
  await settle()
  expect(brief()).toContain('同時刻の予定')
  await h.store.update((s) => ({ ...s, calendar: null }))
  await settle()
  expect(top().querySelector('[data-testid=meeting-brief]')).toBeNull()
  expect(send).toHaveBeenCalledTimes(2)
})
it('§100 shows a phone meeting at exactly three hours and removes it at start', async () => {
  const start = base + 10800001
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(
    response({
      items: [
        {
          ...event,
          start: { dateTime: new Date(start).toISOString() },
          end: { dateTime: new Date(start + 600000).toISOString() },
        },
      ],
    }),
  )
  await open()
  const brief = () => top().querySelector('[data-testid=meeting-brief]')
  expect(brief()).toBeNull()
  now++
  wake()
  await settle()
  expect(brief()?.textContent).toContain('企画会議')
  now = start
  wake()
  await settle()
  expect(brief()).toBeNull()
})
it.each(['text', 'cards'] as const)(
  '§100 protects selection, notice and status in %s with long titles',
  async (style) => {
    send
      .mockResolvedValueOnce(response(token))
      .mockResolvedValueOnce(response({ items: [{ ...event, summary: '会議'.repeat(200) }] }))
    now--
    await open()
    const { hub } = tools(style)
    const opts = { ...h.store.get().settings.hub, style, briefs: true }
    const show = () =>
      hub.frame(
        { layout: startLayout(), images: {}, text: { main: '会話\n名前を自動検索 Wikimedia写真', status: '保存失敗' } },
        opts,
      )
    try {
      expect(show().text.trigger).not.toContain('会議まで')
      now++
      const f = show()
      expect(f.text.trigger).toBe('会議まで10分')
      expect(f.text.main).toContain('タップで閉じる')
      expect(f.text.main).toContain('名前を自動検索 Wikimedia写真')
      expect(f.text.main).toContain('● 会話を選ぶ')
      expect(f.text.status).toBe('保存失敗')
      expect(f.text.main?.split('\n').length).toBeLessThanOrEqual(7)
      expect(hub.input({ kind: 'click' })).toBe('handled')
      expect(show().text.trigger).toBe('今日の概要')
      expect(hub.input({ kind: 'scrollUp' })).toBe('handled')
      expect(show().text.main).toContain('● 予定')
      expect(show().text.main).not.toContain('タップで閉じる')
    } finally {
      hub.leave()
    }
  },
)
it('§100 remembers both dismissed starts after a newly inserted earlier event', async () => {
  send.mockResolvedValueOnce(response(token)).mockResolvedValueOnce(response({ items: [event] }))
  await open()
  const { hub } = tools()
  const opts = { ...h.store.get().settings.hub, style: 'cards' as const, briefs: true }
  const show = () => hub.frame({ layout: startLayout(), images: {}, text: { main: '会話' } }, opts)
  try {
    expect(show().text.trigger).toBe('会議まで10分')
    hub.input({ kind: 'click' })
    send.mockResolvedValueOnce(
      response({
        items: [event, { ...event, summary: '追加', start: { dateTime: new Date(base + 540000).toISOString() } }],
      }),
    )
    await refresh()
    await settle(16)
    expect(show().text.trigger).toBe('会議まで9分')
    hub.input({ kind: 'click' })
    now += 540000
    expect(show().text.trigger).not.toContain('会議まで')
  } finally {
    hub.leave()
  }
})
