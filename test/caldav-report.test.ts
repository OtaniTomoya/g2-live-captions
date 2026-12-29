// @vitest-environment happy-dom
import { expect, it } from 'vitest'
import { taskResources } from '../src/caldav-lists'

const list = new URL('https://tasks.example.invalid/tasks/work/')
const unsafe = (s: string) => s.includes('private')
const wrap = (inner: string) =>
  '<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">' + inner + '</d:multistatus>'
const status = '<d:status>HTTP/1.1 200 OK</d:status>'
const etag = '<d:getetag>"one"</d:getetag>'
const data = '<c:calendar-data>one &amp; two</c:calendar-data>'
const row = (path = '/tasks/work/a.ics') =>
  '<d:response><d:href>' +
  path +
  '</d:href><d:propstat><d:prop>' +
  etag +
  data +
  '</d:prop>' +
  status +
  '</d:propstat></d:response>'
const read = (body: string) => taskResources(wrap(body), list, unsafe)
it('accepts complete absolute or origin-relative direct members and empty lists', () => {
  expect(read('')).toEqual([])
  expect(read(row() + row(list.href + 'b.ics'))).toEqual(
    ['a.ics', 'b.ics'].map((member) => ({ member, etag: '"one"', raw: 'one & two' })),
  )
})
it.each([
  'private.ics',
  '../other/a.ics',
  '?x.ics',
  '%2fa.ics',
  'a.ics#fragment',
  'path/a.ics',
  'a.ics?x',
  'a.vcs',
  'a.ics/',
  'a.ics\n',
])('rejects member %s', (member) => {
  expect(() => read(row(list.pathname + member))).toThrow()
})
it.each([
  row() + row(list.href + 'a.ics'),
  row('/tasks/other/a.ics'),
  row('https://other.invalid/tasks/work/a.ics'),
  row().replace(status, status + status),
  row().replace('200', '404'),
  row().replace('200', '507'),
  row().replace(etag, ''),
  row().replace(data, ''),
  row().replace(data, data + data),
  row().replace('"one"', 'W/"one"'),
  row().replace('"one"', '"private"'),
  row().replace(data, '<d:calendar-data>bad</d:calendar-data>'),
  row() + '<d:response><d:status>HTTP/1.1 507 Insufficient Storage</d:status></d:response>',
])('rejects incomplete or conflicting results %#', (body) => {
  expect(() => read(body)).toThrow()
})
it('enforces resource and list limits', () => {
  expect(() => read(row().replace(data, '<c:calendar-data>' + 'あ'.repeat(22000) + '</c:calendar-data>'))).toThrow()
  const rows = Array.from({ length: 101 }, (_, i) => row(list.pathname + i + '.ics'))
  expect(read(rows.slice(0, 100).join(''))).toHaveLength(100)
  expect(() => read(rows.join(''))).toThrow()
})
