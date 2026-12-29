import { CALDAV_ORIGINS } from '../../src/providers'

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

export { account, allowed, body, collection, entry, origin, password, source, xml }
