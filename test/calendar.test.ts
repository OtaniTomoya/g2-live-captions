// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { meetingContext, readPrimary } from '../src/calendar'

const now = Date.parse('2026-11-02T00:00:00Z')
const when = (minutes: number) => ({ dateTime: new Date(now + minutes * 60000).toISOString() })
const event = (summary: string, start: number, end: number) => ({ summary, start: when(start), end: when(end) })
const signal = () => new AbortController().signal
const read = () => readPrimary('fixture', now, now + 86400000, signal())
afterEach(() => vi.unstubAllGlobals())
describe('§93 primary calendar', () => {
  it('requests only the primary events endpoint, does not request or project addresses and walks an empty page', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ items: [], nextPageToken: 'second' }))
      .mockResolvedValueOnce(
        Response.json({
          items: [
            {
              ...event('会議', 10, 30),
              attendees: [
                { displayName: '担当', email: 'hidden@example.invalid' },
                { email: 'private@example.invalid' },
              ],
              description: '紹介 private@example.invalid',
            },
            { ...event('中止', 0, 2), status: 'cancelled' },
          ],
        }),
      )
    vi.stubGlobal('fetch', send)
    const events = await read()
    expect(events).toHaveLength(1)
    expect(send).toHaveBeenCalledTimes(2)
    for (const [url, init] of send.mock.calls) {
      const u = new URL(url)
      expect(u.origin + u.pathname).toBe('https://www.googleapis.com/calendar/v3/calendars/primary/events')
      expect(u.searchParams.get('fields')).not.toMatch(/email|organizer|creator|conferenceData/i)
      expect(u.searchParams.get('singleEvents')).toBe('true')
      expect(u.searchParams.get('orderBy')).toBe('startTime')
      expect(u.href).not.toContain('fixture')
      expect(init).toMatchObject({
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
      })
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer fixture')
    }
    expect(new URL(send.mock.calls[1]![0]).searchParams.get('pageToken')).toBe('second')
    expect(JSON.stringify(events)).not.toMatch(/@|担当/)
    expect(meetingContext(events, now)).toContain('担当')
    expect(meetingContext(events, now - 1)).toBe('')
  })
  it('prefers ongoing events, honors exclusive ends and preserves ties', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({ items: [event('済', -30, 0), event('先', -2, 4), event('次', -2, 5), event('予定', 6, 9)] }),
    )
    const events = await read()
    expect(meetingContext(events, now)).toContain('先')
    expect(meetingContext(events, now + 240000)).toContain('次')
    expect(meetingContext(events, now + 300000)).toContain('予定')
  })
  it('rejects a repeating page token without returning partial records', async () => {
    const send = vi.fn(async () => Response.json({ items: [event('予定', 0, 9)], nextPageToken: 'loop' }))
    vi.stubGlobal('fetch', send)
    await expect(read()).rejects.toThrow()
    expect(send).toHaveBeenCalledTimes(2)
  })
})
describe('§93 response and lifecycle boundaries', () => {
  it.each([401, 403, 429, 500])('does not expose Google errors or retry HTTP %i', async (status) => {
    const send = vi.fn(async () => new Response('private upstream detail', { status }))
    vi.stubGlobal('fetch', send)
    await expect(read()).rejects.toMatchObject({ status })
    expect(send).toHaveBeenCalledOnce()
  })
  it('rejects partial attendee counts and malformed time ranges rather than publishing a misleading agenda', async () => {
    for (const item of [
      { ...event('一部', 0, 2), attendeesOmitted: true },
      event('逆順', 10, 1),
      { start: { date: '2026-02-30' }, end: { date: '2026-03-01' } },
      { start: when(0), end: { date: '2026-11-03' } },
    ]) {
      vi.stubGlobal('fetch', async () => Response.json({ items: [item] }))
      await expect(read()).rejects.toThrow()
    }
  })
  it('maps all-day dates to local midnight through daylight saving, excluding the following day', async () => {
    const before = process.env.TZ
    try {
      process.env.TZ = 'America/New_York'
      const start = new Date(2026, 10, 1).getTime()
      const end = new Date(2026, 10, 2).getTime()
      vi.stubGlobal('fetch', async () =>
        Response.json({ items: [{ summary: '終日', start: { date: '2026-11-01' }, end: { date: '2026-11-02' } }] }),
      )
      const events = await readPrimary('fixture', start, end, signal())
      expect(events).toMatchObject([{ start, end, allDay: true }])
      expect(end - start).toBe(25 * 3600000)
      expect(meetingContext(events, end)).toBe('')
    } finally {
      if (before === undefined) delete process.env.TZ
      else process.env.TZ = before
    }
  })
  it('does not request or publish from a cancelled read even when a provider ignores cancellation', async () => {
    const controller = new AbortController()
    const send = vi.fn(async () => {
      controller.abort()
      return Response.json({ items: [event('取下', 1, 3)], nextPageToken: 'second' })
    })
    vi.stubGlobal('fetch', send)
    for (let i = 0; i < 2; i++)
      await expect(readPrimary('fixture', now, now + 86400000, controller.signal)).rejects.toThrow()
    expect(send).toHaveBeenCalledOnce()
  })
  it('rejects an oversized response and caps pages even with unique continuation tokens', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ items: [], unexpected: 'a'.repeat(524288) }))
    await expect(read()).rejects.toThrow()
    let pages = 0
    vi.stubGlobal('fetch', async () => Response.json({ items: [], nextPageToken: String(++pages) }))
    await expect(read()).rejects.toThrow()
    expect(pages).toBe(10)
  })
})
it('§93 treats an opaque page token exclusively as a query value on the same primary route', async () => {
  const token = '//invalid.example/another?calendarId=other&fields=items(attendees/email)#x'
  const send = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ items: [], nextPageToken: token }))
    .mockResolvedValueOnce(Response.json({ items: [] }))
  vi.stubGlobal('fetch', send)
  await read()
  expect(send).toHaveBeenCalledTimes(2)
  const first = new URL(send.mock.calls[0]![0])
  const next = new URL(send.mock.calls[1]![0])
  expect(next.searchParams.get('pageToken')).toBe(token)
  next.searchParams.delete('pageToken')
  expect(next.href).toBe(first.href)
  expect(next.searchParams.has('calendarId')).toBe(false)
  expect(next.searchParams.getAll('fields')).toHaveLength(1)
})
it('§93 rejects invalid credentials and request windows without making a request', async () => {
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  for (const [token, start, end] of [
    ['', now, now + 1],
    ['a\nb', now, now + 1],
    ['fixture', now, now],
    ['fixture', NaN, now],
    ['fixture', now, now + 44 * 86400000],
  ] as const) {
    await expect(readPrimary(token, start, end, signal())).rejects.toThrow()
  }
  expect(send).not.toHaveBeenCalled()
})
it('§93 masks address-bearing fields, drops raw metadata and keeps names confined to a single meeting', async () => {
  const data = {
    ...event('Ｘ＠example.invalid', 0, 30),
    location: 'private@example.invalid',
    description: 'a@b.invalid',
    attendees: [{ displayName: '担当者' }, { displayName: 'x@x.invalid' }, {}],
    organizer: { displayName: '非公開' },
    conferenceData: { entryPoints: [{ uri: 'https://example.invalid/meeting' }] },
  }
  vi.stubGlobal('fetch', async () => Response.json({ items: [data, event('後続', 30, 40)] }))
  const events = await read()
  expect(events[0]?.attendeeCount).toBe(3)
  expect(JSON.stringify(events)).not.toMatch(/invalid|担当者|非公開/)
  expect(meetingContext(events, now)).toContain('担当者')
  expect(meetingContext(events, now)).not.toMatch(/invalid|非公開/)
  expect(meetingContext(events, now + 1800000)).toBe('後続')
  expect(meetingContext(structuredClone(events), now)).not.toContain('担当者')
})
it('§93 requests whole seconds outwards, retaining only exact overlaps', async () => {
  const send = vi.fn(async () => Response.json({ items: [event('済', -1, 0), event('開催', 0, 1), event('後', 2, 3)] }))
  vi.stubGlobal('fetch', send)
  const events = await readPrimary('fixture', now + 1, now + 60001, signal())
  expect(events.map((e) => e.summary)).toEqual(['開催'])
  const query = new URL(String(vi.mocked(fetch).mock.calls[0]![0])).searchParams
  const lower = Date.parse(query.get('timeMin')!)
  expect(lower).toBeLessThanOrEqual(now)
  expect(lower % 1000).toBe(0)
  const upper = Date.parse(query.get('timeMax')!)
  expect(upper).toBeGreaterThanOrEqual(now + 61000)
  expect(upper % 1000).toBe(0)
})
it('§93 keeps the context within 1000 Unicode characters even with astral symbols', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({ items: [{ ...event('会議', 0, 30), description: '📅'.repeat(2000) }] }),
  )
  const context = meetingContext(await read(), now)
  expect(Array.from(context)).toHaveLength(1000)
  expect(context.endsWith('📅')).toBe(true)
})
it('§93 uses one deadline across pages and stops waiting for a stalled response', async () => {
  const timer = new AbortController()
  const deadline = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timer.signal)
  try {
    const send = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ items: [], nextPageToken: 'second' }))
      .mockReturnValueOnce(new Promise(() => {}))
    vi.stubGlobal('fetch', send)
    const pending = read()
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
    timer.abort()
    await expect(pending).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(deadline).toHaveBeenCalledExactlyOnceWith(10000)
  } finally {
    deadline.mockRestore()
  }
})
it.each(['network', 'schema', 'provider'])('§93 discards private error details on %s failure', async (kind) => {
  const marker = '合成した非公開情報'
  vi.stubGlobal('fetch', async () => {
    if (kind === 'network') throw new Error(marker)
    if (kind === 'provider') return new Response(marker, { status: 403 })
    return Response.json({ items: [{ summary: marker, status: marker }] })
  })
  const error = await read().catch((e) => e)
  expect(error).toBeInstanceOf(Error)
  expect(String(error) + JSON.stringify(error)).not.toMatch(/合成した非公開情報|fixture/)
})
it.each([
  ['Pacific/Kiritimati', '-12:00'],
  ['Pacific/Pago_Pago', '+14:00'],
] as const)(
  '§93 retains a local all-day event in %s when the calendar filters on the opposite side of the date line',
  async (zone, offset) => {
    const before = process.env.TZ
    try {
      process.env.TZ = zone
      const from = new Date(2026, 10, 2, 12).getTime()
      const until = from + 60000
      const start = Date.parse('2026-11-02T00:00:00' + offset)
      const end = Date.parse('2026-11-03T00:00:00' + offset)
      vi.stubGlobal('fetch', async (input: string) => {
        const q = new URL(input).searchParams
        const overlaps = Date.parse(q.get('timeMin')!) < end && Date.parse(q.get('timeMax')!) > start
        return Response.json({
          items: overlaps
            ? [
                { summary: '同じ日', start: { date: '2026-11-02' }, end: { date: '2026-11-03' } },
                event('範囲外', 3000, 3100),
              ]
            : [],
        })
      })
      expect((await readPrimary('fixture', from, until, signal())).map((s) => s.summary)).toEqual(['同じ日'])
    } finally {
      if (before === undefined) delete process.env.TZ
      else process.env.TZ = before
    }
  },
)
it.each(['&#64;', '&#x40;', '&commat;', '%40', '%2540', '%EF%BC%A0'])(
  '§93 excludes encoded address %s',
  async (sep) => {
    const text = 'private' + sep + 'example.invalid'
    vi.stubGlobal('fetch', async () =>
      Response.json({
        items: [
          {
            ...event('会議', 0, 30),
            description: 'mailto:' + text,
            location: text,
            attendees: [{ displayName: text }],
          },
        ],
      }),
    )
    const events = await read()
    expect(meetingContext(events, now)).toBe('会議')
    expect(JSON.stringify(events)).not.toContain('private')
  },
)
it('§93 rejects a final page after ten seconds have elapsed even before the timeout callback', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  try {
    vi.stubGlobal('fetch', async () => {
      clock.mockReturnValue(now + 10001)
      return Response.json({ items: [event('遅延', 0, 5)] })
    })
    await expect(read()).rejects.toMatchObject({ name: 'TimeoutError' })
  } finally {
    clock.mockRestore()
  }
})
it('§93 retains ordinary HTML entities without interpreting tags', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({
      items: [
        {
          ...event('研究開発 &amp; 営業', 0, 30),
          description: '進捗&nbsp;確認',
          location: 'a&amp;#64;example.invalid',
        },
      ],
    }),
  )
  const events = await read()
  expect(meetingContext(events, now)).toMatch(/^研究開発 & 営業\n進捗\s確認$/)
  expect(events[0]?.location).toBe('')
})
