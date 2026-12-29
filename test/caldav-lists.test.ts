// @vitest-environment happy-dom
import { expect, it } from 'vitest'
import { taskCollections } from '../src/caldav-lists'

const home = new URL('https://dav.example.invalid/tasks/')
const unsafe = (value: string) => value.includes('unsafe')
const wrap = (s: string) =>
  '<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">' + s + '</d:multistatus>'
const comp = '<c:comp name="VTODO"/>'
const row = (href: string, types = comp) =>
  '<d:response><d:href>' +
  href +
  '</d:href><d:propstat><d:prop><d:displayname>仕事</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><c:supported-calendar-component-set>' +
  types +
  '</c:supported-calendar-component-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>'
const root = row('/tasks/', '')
const work = row('/tasks/work/')
it('resolves namespace URIs and separates same-name lists', () => {
  expect(
    taskCollections(
      wrap(root + work + row(home.href + 'other/'))
        .replaceAll('d:', 'abc:')
        .replace('xmlns:d=', 'xmlns:abc='),
      home,
      unsafe,
    ),
  ).toEqual([
    { id: 'work', name: '仕事', position: 1 },
    { id: 'other', name: '仕事', position: 2 },
  ])
  expect(taskCollections(wrap(work), home, unsafe, 'work')).toHaveLength(1)
})
it.each([
  row('/tasks/work/', ''),
  row('/tasks/work/', comp + '<c:comp name="VEVENT"/>'),
  work.replace('VTODO', 'VEVENT'),
  work.replace('200 OK', '404 Not Found'),
  work.replace('仕事', 'unsafe'),
  work.replace('仕事', '\u202e'),
  work.replace('c:comp', 'd:comp'),
  work.replace('c:calendar', 'd:calendar'),
  work.replace('d:collection', 'c:collection'),
  work.replace(/<c:supported.*supported-calendar-component-set>/, ''),
])('skips ineligible collection %#', (input) => {
  expect(taskCollections(wrap(root + input), home, unsafe)).toEqual([])
  expect(() => taskCollections(wrap(input), home, unsafe, 'work')).toThrow()
})
it.each([
  '//other.invalid/tasks/work/',
  home.href + '../tasks/work/',
  '/tasks/%2f/',
  '/tasks/unsafe/',
  '/tasks/work/?x/',
  '/tasks/sub/work/',
  '/tasks/work#x/',
  'https://dav.example.invalid.evil.invalid/tasks/work/',
  '/tasks/work',
  '/tasks/../',
  '/tasks//',
])('rejects ambiguous paths %#', (path) => {
  expect(() => taskCollections(wrap(root + row(path)), home, unsafe)).toThrow()
})
it.each([
  wrap(work),
  wrap(root + work + row(home.href + 'work/')),
  wrap(root + work.replace('200 OK', '403 Forbidden')),
  wrap(root + work.replace('<d:prop>', '<d:prop><d:displayname/>')),
  wrap(root + work.replace('<d:href>', '<d:href/><d:href>')),
  '<!DOCTYPE xml>' + wrap(root),
  wrap(root).replace('DAV:', 'DAV2:'),
  wrap(root + '<d:status/>'),
  wrap(root) + ' '.repeat(524288),
])('rejects malformed and partial responses %#', (xml) => {
  expect(() => taskCollections(xml, home, unsafe)).toThrow()
})
it.each([
  work.replace(comp, comp + 'VEVENT'),
  work.replace(comp, '<c:comp name="VTODO">VEVENT</c:comp>'),
  work.replace('仕事', 'un&#x200B;safe'),
  work.replace('仕事', 'un safe'),
  work.replace('仕事', '\u2800'),
])('never shows malformed component restrictions or concealed secrets %#', (input) => {
  expect(taskCollections(wrap(root + input), home, unsafe)).toEqual([])
})
it.each([
  work.replace('</d:response>', '<d:error/></d:response>'),
  work.replace('</d:propstat>', '<d:error/></d:propstat>'),
  work.replace('<d:prop>', '<d:prop><d:status>HTTP/1.1 500 Failed</d:status></d:prop><d:prop>'),
])('rejects contradictory property responses %#', (input) => {
  expect(() => taskCollections(wrap(root + input), home, unsafe)).toThrow()
})
it('never returns more than 100 list choices', () => {
  const rows = Array.from({ length: 101 }, (_, i) => row('/tasks/set' + i + '/'))
  expect(taskCollections(wrap(root + rows.slice(0, 100).join('')), home, unsafe)).toHaveLength(100)
  expect(() => taskCollections(wrap(root + rows.join('')), home, unsafe)).toThrow()
})
it('handles a separate unsupported property status without losing other collections', () => {
  const missing = row('/tasks/mixed/')
    .replace(/<c:supported.*supported-calendar-component-set>/, '')
    .replace(
      '</d:response>',
      '<d:propstat><d:prop><c:supported-calendar-component-set/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>',
    )
  expect(taskCollections(wrap(root + missing + work), home, unsafe)).toEqual([
    { id: 'work', name: '仕事', position: 1 },
  ])
})

import { afterEach, beforeEach, vi } from 'vitest'
import { discoverTasks } from '../src/caldav-discovery'
import { CALDAV_ORIGINS, WEBDAV_ORIGINS } from '../src/providers'

const allowed = CALDAV_ORIGINS as Set<string>
const other = WEBDAV_ORIGINS as Set<string>
const password = 'g2cal_' + 'A'.repeat(43)
const source = () => ({
  origin: home.origin,
  password,
  signal: new AbortController().signal,
  active: () => true,
  authorized: async () => true,
  unsafe,
})
const response = (xml = wrap(root + work), status = 207, mime = 'application/xml; charset=utf-8') =>
  new Response(xml, { status, headers: { 'Content-Type': mime } })
const send = vi.fn(async () => response())
beforeEach(() => {
  vi.stubGlobal('origin', 'https://phone.example.org')
  vi.stubGlobal('fetch', send)
  allowed.add(home.origin)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  send.mockReset()
  allowed.clear()
  other.clear()
})
it.each([undefined, 'work'])('requests only the configured home or the selected list %#', async (selected) => {
  send.mockResolvedValueOnce(response(wrap(selected ? work : root + work)))
  expect(await discoverTasks(source(), selected)).toEqual({ lists: [{ id: 'work', name: '仕事', position: 1 }] })
  expect(send).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenCalledWith(
    home.href + (selected ? 'work/' : ''),
    expect.objectContaining({
      method: 'PROPFIND',
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      headers: expect.objectContaining({
        Authorization: 'Basic ' + btoa('g2:' + password),
        Depth: selected ? '0' : '1',
      }),
      body: expect.not.stringMatching(/calendar-data|VEVENT|g2cal_/),
    }),
  )
})
it.each(['../x', '%2f', 'unsafe', password, '', 'a?b', 'a/b'])('refuses arbitrary discovery targets %#', async (id) => {
  expect(await discoverTasks(source(), id)).toHaveProperty('error')
  expect(send).not.toHaveBeenCalled()
})
it('rejects unconfigured, colliding and stale hosts or passwords before disclosure', async () => {
  for (const fields of [
    { origin: 'https://other.invalid' },
    { password: 'wrong' },
    { active: () => false },
    { authorized: async () => false },
    { signal: AbortSignal.abort() },
  ])
    expect(await discoverTasks({ ...source(), ...fields })).toHaveProperty('error')
  other.add(home.origin)
  expect(await discoverTasks(source())).toHaveProperty('error')
  allowed.clear()
  expect(await discoverTasks(source())).toHaveProperty('error')
  expect(send).not.toHaveBeenCalled()
})
it.each([
  response('', 401),
  response('', 403),
  response('', 200),
  response(wrap(root + work), 207, 'text/html'),
  response('bad'),
  response(wrap(root + work.replace('work', password))),
  response(wrap(root + work) + ' '.repeat(524288)),
])('refuses invalid or unsafe response %#', async (res) => {
  send.mockResolvedValueOnce(res)
  expect(await discoverTasks(source())).toHaveProperty('error')
  expect(send).toHaveBeenCalledTimes(1)
})
it('checks permission again after the response', async () => {
  const authorized = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  expect(await discoverTasks({ ...source(), authorized })).toHaveProperty('error')
  expect(authorized).toHaveBeenCalledTimes(2)
})
it('bounds a hung request', async () => {
  const timer = new AbortController()
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timer.signal)
  send.mockImplementationOnce(() => new Promise(() => queueMicrotask(() => timer.abort())))
  expect(await discoverTasks(source())).toHaveProperty('error')
  expect(AbortSignal.timeout).toHaveBeenCalledWith(15000)
})
it.each(['before', 'after'])(
  'does not cross a lifecycle change in the last authorization microtask %s',
  async (phase) => {
    let active = true
    let reads = 0
    const authorized = async () => {
      if (++reads === (phase === 'before' ? 1 : 2))
        queueMicrotask(() =>
          queueMicrotask(() =>
            queueMicrotask(() => {
              active = false
            }),
          ),
        )
      return true
    }
    expect(await discoverTasks({ ...source(), active: () => active, authorized })).toHaveProperty('error')
    expect(send).toHaveBeenCalledTimes(phase === 'before' ? 0 : 1)
  },
)

import { allowedSearx, caldavOrigin, networkWhitelist, webdavOrigin } from '../src/providers'

it('isolates the build destination from other services and the app', () => {
  expect(caldavOrigin()).toBe(home.origin)
  expect(networkWhitelist()).toContain(home.origin)
  expect(allowedSearx(home.origin)).toBe(false)
  other.add(home.origin)
  expect(caldavOrigin()).toBeUndefined()
  expect(webdavOrigin()).toBeUndefined()
  other.clear()
  vi.stubGlobal('origin', home.origin)
  expect(caldavOrigin()).toBeUndefined()
})
it('rejects a redirected multistatus even when the body looks valid', async () => {
  send.mockResolvedValueOnce(Object.defineProperty(response(), 'redirected', { value: true }))
  expect(await discoverTasks(source())).toHaveProperty('error')
})
it('rejects invalid UTF-8 even in display text', async () => {
  const bytes = new TextEncoder().encode(wrap(root + work.replace('仕事', '~')))
  bytes[bytes.indexOf(126)] = 255
  send.mockResolvedValueOnce(new Response(bytes, { status: 207, headers: { 'Content-Type': 'text/xml' } }))
  expect(await discoverTasks(source())).toHaveProperty('error')
})
it('does not display the current password or its Basic representation', async () => {
  for (const secret of [password, btoa('g2:' + password)]) {
    send.mockResolvedValueOnce(response(wrap(root + work.replace('仕事', secret))))
    expect(await discoverTasks(source())).toEqual({ lists: [] })
  }
})

import { canonicalBaseUrl, hasDedicatedKey } from '../src/config'
import { scriptContainsSecret } from '../src/secret-formats'

const alternate = 'g2cal_' + 'Z'.repeat(43)
it.each([
  alternate,
  btoa('g2:' + alternate),
  btoa('g2:' + alternate).replace(/=+$/, ''),
  btoa('g2:' + password).replace(/=+$/, ''),
])('blocks other and unpadded task credentials in service inputs and display labels %#', async (secret) => {
  send.mockResolvedValueOnce(response(wrap(root + work.replace('仕事', secret))))
  expect(await discoverTasks(source())).toEqual({ lists: [] })
  expect(hasDedicatedKey(secret)).toBe(true)
  expect(canonicalBaseUrl('https://other.invalid/' + secret)).toBeNull()
  expect(scriptContainsSecret(secret)).toBe(true)
})
it('blocks alternate credentials in list paths before sending', async () => {
  expect(await discoverTasks(source(), alternate)).toHaveProperty('error')
  expect(send).not.toHaveBeenCalled()
})
it('accepts mixed-case VTODO values without relaxing XML names', () => {
  const mixed = work.replace('VTODO', 'vTodo')
  expect(taskCollections(wrap(root + mixed), home, unsafe)).toHaveLength(1)
  expect(taskCollections(wrap(root + mixed.replace('c:comp ', 'c:Comp ')), home, unsafe)).toEqual([])
})

it.each([
  work.replace('</d:response>', '<d:response><d:status>HTTP/1.1 507 Failed</d:status></d:response>'),
  work.replace('</d:propstat>', '<d:href>/tasks/other/</d:href></d:propstat>'),
  work.replace('</d:prop>', '<d:status>HTTP/1.1 500 Failed</d:status></d:prop>'),
  work.replace('<d:collection/>', '<d:collection/><d:response/>'),
  work.replace('<d:response>', '<d:response>failed'),
  work.replace('<d:propstat>', '<d:propstat><![CDATA[failed]]>'),
  work.replace('<d:prop>', '<d:prop>failed'),
])('rejects misplaced DAV elements and structural text for both discovery and recheck %#', (input) => {
  expect(() => taskCollections(wrap(root + input), home, unsafe)).toThrow()
  expect(() => taskCollections(wrap(input), home, unsafe, 'work')).toThrow()
})
it('rejects stray text directly in multistatus', () => {
  expect(() => taskCollections(wrap('failed' + root + work), home, unsafe)).toThrow()
})
