export type ScreenTarget = {
  tabId: number
  windowId: number
  focused: boolean
  active: boolean
  incognito: boolean
  url: string
  pending: boolean
  split: boolean
  status: string
}
export function eligible(t: ScreenTarget) {
  if (
    t.tabId < 0 ||
    t.windowId < 0 ||
    !t.focused ||
    !t.active ||
    t.pending ||
    t.incognito ||
    t.split ||
    t.status !== 'complete'
  )
    throw Error()
  const url = new URL(t.url)
  const host = url.hostname.replace(/\.+$/, '')
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    ['chromewebstore.google.com', 'chrome.google.com', 'microsoftedge.microsoft.com'].includes(host)
  )
    throw Error()
}
export function bindScreen(inspect: () => Promise<ScreenTarget>) {
  const job = new AbortController()
  const { signal } = job
  let started = false
  const prepare = async (
    capture: (windowId: number) => Promise<string>,
    encode: (raw: string, signal: AbortSignal) => Promise<ArrayBuffer>,
  ) => {
    if (started) throw Error()
    started = true
    signal.throwIfAborted()
    const original = await inspect()
    signal.throwIfAborted()
    eligible(original)
    const verify = async () => {
      signal.throwIfAborted()
      const t = await inspect()
      signal.throwIfAborted()
      eligible(t)
      if (t.tabId !== original.tabId || t.windowId !== original.windowId || t.url !== original.url) throw Error()
    }
    const raw = await capture(original.windowId)
    await verify()
    signal.throwIfAborted()
    const bytes = await encode(raw, signal)
    await verify()
    signal.throwIfAborted()
    let consumed = false
    return {
      bytes,
      async confirm() {
        if (consumed) throw Error()
        consumed = true
        await verify()
        signal.throwIfAborted()
        return {
          bytes,
          async allowed() {
            try {
              await verify()
              return !signal.aborted
            } catch {
              return false
            }
          },
        }
      },
    }
  }
  return { prepare, revoke: () => job.abort(), signal }
}
