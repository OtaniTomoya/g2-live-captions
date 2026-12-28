interface DocumentRef {
  documentId: string
  parentDocumentId?: string
  frameId: number
  parentFrameId: number
  frameType: string
  documentLifecycle: string
  errorOccurred: boolean
  url: string
}
export function frameOrigin(raw: string) {
  if (!URL.canParse(raw)) return
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return
  if (
    !/^(?:[a-z0-9]{1,12}-powerpoint\.officeapps\.live\.com|powerpoint\.cloud\.microsoft|powerpoint\.office\.com)$/.test(
      url.hostname,
    )
  )
    return
  return url.origin
}
export function directPresentation(frames: DocumentRef[], doc: string, origin: string) {
  if (!origin || frameOrigin(origin) !== origin) throw Error()
  const active = frames.filter((f) => f.documentLifecycle === 'active' && !f.errorOccurred)
  const roots = active.filter((f) => f.frameId === 0 && f.documentId === doc && f.frameType === 'outermost_frame')
  const root = roots[0]
  if (roots.length !== 1 || !root || root.parentFrameId !== -1) throw Error()
  if (!sharePoint(root.url)) throw Error()
  const parent = new URL(root.url)
  const candidates = active.filter((f) => frameOrigin(f.url))
  const [frame] = candidates
  if (
    candidates.length !== 1 ||
    !frame ||
    frameOrigin(frame.url) !== origin ||
    !frame.documentId ||
    frame.documentId === doc ||
    frame.parentFrameId !== 0 ||
    frame.parentDocumentId !== doc ||
    frame.frameType !== 'sub_frame'
  )
    throw Error()
  const url = new URL(frame.url)
  if (!/^\/p\/powerpointframe\.aspx$/i.test(url.pathname)) throw Error()
  const refs = [...url.searchParams].filter(([k]) => k.toLowerCase() === 'wopisrc')
  if (refs.length !== 1 || !refs[0]?.[1]) throw Error()
  const source = new URL(refs[0][1])
  if (
    source.origin !== parent.origin ||
    source.protocol !== 'https:' ||
    source.username ||
    source.password ||
    source.port ||
    source.pathname === '/'
  )
    throw Error()
  return { documentId: frame.documentId, origin }
}

async function identity(frames: DocumentRef[], doc: string, origin: string) {
  const { documentId } = directPresentation(frames, doc, origin)
  const root = frames.find((f) => f.documentId === doc)
  const child = frames.find((f) => f.documentId === documentId)
  if (!root || !child) throw Error()
  const bytes = new TextEncoder().encode(JSON.stringify([doc, root.url, documentId, child.frameId, child.url]))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return { documentId, stamp: new Uint8Array(digest).join('.') }
}
function lease(doc: string, origin: string, documentId: string, stamp: string) {
  let active = true
  return {
    documentId,
    revoke: () => {
      active = false
    },
    async check(frames: DocumentRef[]) {
      if (!active) throw Error()
      try {
        const observed = await identity(frames, doc, origin)
        if (!active || observed.stamp !== stamp) throw Error()
      } catch {
        active = false
        throw Error()
      }
    },
  }
}
export async function bindPresentation(frames: DocumentRef[], doc: string, origin: string) {
  const { documentId, stamp } = await identity(frames, doc, origin)
  return lease(doc, origin, documentId, stamp)
}
export function framePermissions(host: string | undefined, relay: string | undefined) {
  if (!host) return {}
  if (!relay || frameOrigin(host) !== host || new URL(relay).hostname === new URL(host).hostname)
    throw Error('Invalid presenter origin')
  return { optional_permissions: ['webNavigation'], optional_host_permissions: [host + '/*'] }
}
export function frameHost() {
  const origins = chrome.runtime.getManifest().optional_host_permissions
  const host = origins?.[0]?.replace(/\/\*$/, '')
  if (origins?.length === 1 && host && frameOrigin(host) === host) return host
}

export function sharePoint(value: string) {
  if (!URL.canParse(value)) return false
  const parent = new URL(value)
  if (
    parent.protocol !== 'https:' ||
    parent.username ||
    parent.password ||
    parent.port ||
    !/^[a-z0-9-]+\.sharepoint\.com$/.test(parent.hostname) ||
    !/\/_layouts\/15\/Doc\.aspx$/i.test(parent.pathname)
  )
    return false
  const refsTop = [...parent.searchParams].filter(([name]) => name.toLowerCase() === 'sourcedoc')
  if (refsTop.length !== 1 || !refsTop[0]?.[1].trim()) return false
  return true
}
