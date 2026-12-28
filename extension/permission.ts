const key = 'embedded-slides-permission'
export async function sweep(remove: () => Promise<void>) {
  return navigator.locks.request(key, { ifAvailable: true }, async (lock) => {
    if (!lock) return false
    await remove()
    return true
  })
}
export async function exclusive(signal: AbortSignal, remove: () => Promise<void>, run: () => Promise<void>) {
  return navigator.locks.request(key, { ifAvailable: true }, async (lock) => {
    if (!lock) throw Error()
    signal.throwIfAborted()
    await remove()
    signal.throwIfAborted()
    try {
      await run()
    } finally {
      await remove()
    }
  })
}
export async function grant(signal: AbortSignal, request: () => Promise<boolean>, contains: () => Promise<boolean>) {
  signal.throwIfAborted()
  // The permission dialog must be opened synchronously from a button gesture.
  const granted = await request()
  signal.throwIfAborted()
  if (!granted || !(await contains())) throw Error()
  signal.throwIfAborted()
}
export async function onOwnerDisconnect(remove: () => Promise<void>) {
  if (await sweep(remove)) return
  // A port may disconnect just before its document releases its Web Lock.
  await new Promise((resolve) => setTimeout(resolve, 500))
  await sweep(remove)
}
export class CleanupFailure extends Error {}
export function access(host: string) {
  const required = { permissions: ['webNavigation' as const], origins: [host + '/*'] }
  return {
    request: () => chrome.permissions.request(required),
    contains: () => chrome.permissions.contains(required),
    remove: async () => {
      try {
        const current = await chrome.permissions.getAll()
        const permissions = required.permissions.filter((p) => current.permissions?.includes(p))
        const origins = required.origins.filter((p) => current.origins?.includes(p))
        if ((permissions.length || origins.length) && !(await chrome.permissions.remove({ permissions, origins })))
          throw Error()
      } catch {
        throw new CleanupFailure()
      }
    },
  }
}
