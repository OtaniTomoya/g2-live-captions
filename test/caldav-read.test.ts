// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { caldavTasks } from '../src/caldav-discovery'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { CALDAV_ORIGINS } from '../src/providers'
import type { ChoiceReview } from '../src/task-choice'

const origin = 'https://tasks.example.invalid'
const allowed = CALDAV_ORIGINS as Set<string>
const account = crypto.randomUUID()
const password = 'g2cal_' + 'A'.repeat(43)
const source = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Test//EN',
  'BEGIN:VTODO',
  'UID:abc',
  'DTSTAMP:20260201T120000Z',
  'SUMMARY:確認',
  'DESCRIPTION:非表示',
  'END:VTODO',
  'END:VCALENDAR',
  '',
].join('\r\n')
const xml = (body: string) =>
  new Response('<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">' + body + '</d:multistatus>', {
    status: 207,
    headers: { 'Content-Type': 'application/xml' },
  })
const row = (name: string, props: string) =>
  '<d:response><d:href>/tasks/work/' +
  name +
  '</d:href><d:propstat><d:prop>' +
  props +
  '</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>'
const collection = (type = 'VTODO') =>
  xml(
    row(
      '',
      '<d:displayname>仕事</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><c:supported-calendar-component-set><c:comp name="' +
        type +
        '"/></c:supported-calendar-component-set>',
    ),
  )
const entry = (name = 'a', body = source) =>
  row(name + '.ics', '<d:getetag>"v1"</d:getetag><c:calendar-data>' + body + '</c:calendar-data>')
const body = (raw = source, etag = '"v1"', status = 200) =>
  new Response(raw, { status, headers: { ETag: etag, 'Content-Type': 'text/calendar; charset=utf-8' } })
afterEach(() => {
  allowed.clear()
  vi.unstubAllGlobals()
})
function setup() {
  allowed.add(origin)
  vi.stubGlobal('origin', 'https://app.example.org')
  const send = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', send)
  const settings = SettingsSchema.parse({
    ...DEFAULT_SETTINGS,
    caldav: { generation: account, origin, apiKey: password },
  })
  const review: ChoiceReview = {
    account,
    service: 'caldav',
    list: 'work',
    generation: crypto.randomUUID(),
    stamp: crypto.randomUUID(),
    pending: undefined,
    links: [],
    unresolved: 0,
  }
  const controller = new AbortController()
  const verify = vi.fn(async () => true)
  const read = () => caldavTasks({ settings, review, active: () => true, verify, signal: controller.signal })
  return { read, review, send, controller, verify }
}
it('queries the selected list and verifies a full resource without exposing URLs or metadata', async () => {
  const { read, send } = setup()
  send
    .mockResolvedValueOnce(collection())
    .mockResolvedValueOnce(xml(entry() + entry('b', source.replace('SUMMARY', 'RRULE:FREQ=DAILY\r\nSUMMARY'))))
    .mockResolvedValueOnce(collection())
    .mockResolvedValueOnce(body())
  const page = await read()
  expect(page).toMatchObject({
    skipped: 1,
    items: [
      {
        remote: expect.stringMatching(/^[a-f0-9]{64}$/),
        version: expect.any(String),
        value: { title: '確認', done: false, due: null },
      },
    ],
  })
  if (!page.items) throw Error()
  const { verify, ...expected } = page.items[0]!
  expect(JSON.stringify(page)).not.toMatch(/非表示|a\.ics|v1|g2cal_|https:/)
  expect(await verify()).toEqual(expected)
  expect(send.mock.calls.map(([, init]) => init?.method)).toEqual(['PROPFIND', 'REPORT', 'PROPFIND', 'GET'])
  for (const [url, init] of send.mock.calls) {
    expect(url).toBe(origin + '/tasks/work/' + (init?.method === 'GET' ? 'a.ics' : ''))
    expect(init).toMatchObject({
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      headers: { Authorization: 'Basic ' + btoa('g2:' + password) },
    })
  }
  expect(send.mock.calls[1]?.[1]?.body).toContain('name="VTODO"')
  expect(send.mock.calls[3]?.[1]?.headers).toEqual(expect.objectContaining({ 'If-Match': '"v1"' }))
})
it.each([
  () => body(source, '"other"'),
  () => body(source.replace('確認', '変更')),
  () => body(source.replace('UID:abc', 'UID:def')),
  () => body(source, '"v1"', 404),
  () => body(source, '"v1"', 412),
  () => body('a'.repeat(65537)),
  () => new Response(source),
])('does not apply stale or unavailable reads %#', async (reply) => {
  const { read, send } = setup()
  send
    .mockResolvedValueOnce(collection())
    .mockResolvedValueOnce(xml(entry()))
    .mockResolvedValueOnce(collection())
    .mockResolvedValueOnce(reply())
  const item = (await read()).items![0]!
  expect(await item.verify()).toBeNull()
  expect(send).toHaveBeenCalledTimes(4)
})
it('rejects duplicate UIDs even at different paths', async () => {
  const { read, send } = setup()
  send.mockResolvedValueOnce(collection()).mockResolvedValueOnce(xml(entry() + entry('b')))
  expect(await read()).toEqual({ error: 'failed' })
})
it('never queries a mixed calendar', async () => {
  const { read, send } = setup()
  send.mockResolvedValueOnce(collection('VEVENT'))
  expect(await read()).toEqual({ error: 'failed' })
  expect(send).toHaveBeenCalledOnce()
})
it.each(['revoke', 'abort'] as const)('forgets results on %s during REPORT', async (mode) => {
  const { read, send, controller, verify } = setup()
  send.mockResolvedValueOnce(collection()).mockImplementationOnce(async () => {
    if (mode === 'abort') controller.abort()
    else verify.mockResolvedValue(false)
    return xml(entry())
  })
  expect((await read()).items).toBeUndefined()
  expect(send).toHaveBeenCalledTimes(2)
})
it('checks list eligibility again before reading a single task', async () => {
  const { read, send } = setup()
  send
    .mockResolvedValueOnce(collection())
    .mockResolvedValueOnce(xml(entry()))
    .mockResolvedValueOnce(collection('VEVENT'))
  const item = (await read()).items![0]!
  expect(await item.verify()).toBeNull()
  expect(send).toHaveBeenCalledTimes(3)
})
it('rejects an identical URN at two distinct member paths', async () => {
  const { read, send } = setup()
  const task = source.replace('UID:abc', 'UID:urn:uuid:' + crypto.randomUUID())
  send.mockResolvedValueOnce(collection()).mockResolvedValueOnce(xml(entry('a', task) + entry('b', task)))
  expect(await read()).toEqual({ error: 'failed' })
})
