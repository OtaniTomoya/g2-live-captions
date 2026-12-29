import { z } from 'zod'

const dav = 'DAV:'
const cal = 'urn:ietf:params:xml:ns:caldav'
export const listProperties =
  '<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop><D:displayname/><D:resourcetype/><C:supported-calendar-component-set/></D:prop></D:propfind>'
const segment = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
function matches(e: Element, name: string, ns = dav) {
  return e.namespaceURI === ns && e.localName === name
}
function children(e: Element, name: string, ns = dav) {
  return Array.from(e.children).filter((child) => matches(child, name, ns))
}
function required(e: Element, name: string) {
  const nodes = children(e, name)
  if (nodes.length !== 1 || !nodes[0]) throw Error()
  return nodes[0]
}
function plain(e: Element) {
  if (e.childElementCount) throw Error()
  return e.textContent ?? ''
}
const structuralNames = new Set([
  'multistatus',
  'response',
  'propstat',
  'prop',
  'status',
  'href',
  'error',
  'location',
  'responsedescription',
])
function structure(parent: Element, ...allowed: string[]) {
  for (const node of parent.childNodes) {
    if ((node.nodeType === Node.TEXT_NODE || node.nodeType === Node.CDATA_SECTION_NODE) && node.textContent?.trim())
      throw Error()
  }
  if (matches(parent, 'prop')) {
    for (const el of parent.getElementsByTagNameNS(dav, '*')) if (structuralNames.has(el.localName)) throw Error()
    return
  }
  for (const child of parent.children)
    if (child.namespaceURI !== dav || !allowed.includes(child.localName)) throw Error()
}
function properties(response: Element, report = false) {
  structure(response, 'href', 'propstat')
  const groups = children(response, 'propstat')
  if (!groups.length) throw Error()
  const found = new Map<string, Element | undefined>()
  for (const group of groups) {
    structure(group, 'prop', 'status')
    const status = plain(required(group, 'status'))
    const code = /^HTTP\/\d+\.\d+ (200|404)(?: [^\r\n]*)?$/.exec(status)?.[1]
    if (!code || (report && code !== '200')) throw Error()
    const container = required(group, 'prop')
    structure(container)
    for (const prop of container.children) {
      const key = report
        ? matches(prop, 'getetag')
          ? 'etag'
          : matches(prop, 'calendar-data', cal)
            ? 'data'
            : undefined
        : prop.namespaceURI === dav && ['displayname', 'resourcetype'].includes(prop.localName)
          ? prop.localName
          : matches(prop, 'supported-calendar-component-set', cal)
            ? 'components'
            : undefined
      if (!key && report) throw Error()
      if (!key) continue
      if (found.has(key)) throw Error()
      found.set(key, code === '200' ? prop : undefined)
    }
  }
  return found
}
function eligible(props: ReturnType<typeof properties>, unsafe: (value: string) => boolean) {
  const type = props.get('resourcetype')
  const supported = props.get('components')
  const label = props.get('displayname')
  if (
    !type ||
    !supported ||
    !label ||
    children(type, 'collection').length !== 1 ||
    children(type, 'calendar', cal).length !== 1
  )
    return
  const component = supported.firstElementChild
  if (
    supported.textContent?.trim() ||
    supported.childElementCount !== 1 ||
    !component ||
    !matches(component, 'comp', cal) ||
    component.getAttribute('name')?.toUpperCase() !== 'VTODO' ||
    component.childElementCount
  )
    return
  const name = plain(label)
  const visible = name.replace(/[\s\p{Default_Ignorable_Code_Point}\p{Cf}\u2800]/gu, '')
  if (name.length > 512 || unsafe(name) || unsafe(visible) || /[\p{Cc}\p{Bidi_Control}]/u.test(name) || !visible) return
  return name
}
function davResponses(xml: string, home: URL) {
  if (
    xml.length > 524288 ||
    /<!DOCTYPE|<!ENTITY/i.test(xml) ||
    home.protocol !== 'https:' ||
    home.href !== home.origin + home.pathname ||
    !home.pathname.endsWith('/')
  )
    throw Error()
  const doc = new DOMParser().parseFromString(xml, 'application/xml')
  const root = doc.documentElement
  if (!root || !matches(root, 'multistatus') || doc.getElementsByTagNameNS('*', 'parsererror').length || doc.doctype)
    throw Error()
  structure(root, 'response')
  const responses = children(root, 'response')
  return responses
}
export function taskCollections(xml: string, home: URL, unsafe: (value: string) => boolean, selected?: string) {
  const responses = davResponses(xml, home)
  if (selected !== undefined && (!segment.safeParse(selected).success || unsafe(selected))) throw Error()
  if (!responses.length || responses.length > 101) throw Error()
  const seen = new Set<string>()
  const lists: { id: string; name: string; position: number }[] = []
  for (const response of responses) {
    const href = plain(required(response, 'href'))
    const path = href.startsWith(home.origin + '/') ? href.slice(home.origin.length) : href
    if (!path.startsWith(home.pathname) || !path.endsWith('/')) throw Error()
    const key = path === home.pathname ? '' : segment.parse(path.slice(home.pathname.length, -1))
    if ((selected !== undefined && key !== selected) || seen.has(key) || (key && unsafe(key))) throw Error()
    seen.add(key)
    const props = properties(response)
    if (!key) continue
    const name = eligible(props, unsafe)
    if (name) lists.push({ id: key, name, position: lists.length + 1 })
  }
  if (selected === undefined ? !seen.has('') : lists.length !== 1) throw Error()
  return lists
}

export const taskQuery =
  '<?xml version="1.0" encoding="utf-8"?><C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop><D:getetag/><C:calendar-data/></D:prop><C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VTODO"/></C:comp-filter></C:filter></C:calendar-query>'

export const memberName = /^[A-Za-z0-9_-]{1,128}\.ics$/
export const strongTag = /^"[!#-~]{1,512}"$/
export function taskResources(xml: string, collection: URL, unsafe: (value: string) => boolean) {
  const responses = davResponses(xml, collection)
  if (responses.length > 100) throw Error()
  const seen = new Set<string>()
  return responses.map((response) => {
    const href = plain(required(response, 'href'))
    const path = href.startsWith(collection.origin + '/') ? href.slice(collection.origin.length) : href
    if (!path.startsWith(collection.pathname)) throw Error()
    const member = path.slice(collection.pathname.length)
    if (!memberName.test(member) || seen.has(member) || unsafe(member)) throw Error()
    seen.add(member)
    const props = properties(response, true)
    const version = props.get('etag')
    const data = props.get('data')
    if (!version || !data) throw Error()
    const etag = plain(version)
    const raw = plain(data)
    if (!strongTag.test(etag) || unsafe(etag) || !raw.trim() || new TextEncoder().encode(raw).length > 65536)
      throw Error()
    return { member, etag, raw }
  })
}
