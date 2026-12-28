import { checkedDispatch } from './dispatch'
import { bindPresentation } from './frames'
import { access, exclusive, grant } from './permission'
import { channel, type Request } from './source'

type Options = {
  tabId: number
  root: string
  host: string
  parent: Request
  life: AbortSignal
  prompt: (accept: () => void) => void
  ready: (request: Request) => void
  failed: () => void
}
export async function embedded({ tabId, root, host, parent, life, prompt, ready, failed }: Options) {
  const permission = access(host)
  const verifyRoot = async (signal: AbortSignal) => {
    if ((await parent<string>({ kind: 'parent' }, signal)) !== 'PowerPoint') throw Error()
  }
  await verifyRoot(life)
  const frames = async () => {
    const result = await chrome.webNavigation.getAllFrames({ tabId })
    if (!result) throw Error()
    return result
  }
  await exclusive(life, permission.remove, async () => {
    const owner = chrome.runtime.connect({ name: 'frame-owner' })
    const removed = (p: chrome.permissions.Permissions) => {
      if (p.permissions?.includes('webNavigation') || p.origins?.includes(host + '/*')) failed()
    }
    let child: chrome.runtime.Port | undefined
    try {
      await new Promise<void>((resolve, reject) => {
        const cancel = () => reject(Error())
        life.addEventListener('abort', cancel, { once: true })
        prompt(() => {
          life.removeEventListener('abort', cancel)
          grant(life, permission.request, permission.contains).then(resolve, reject)
        })
      })
      life.throwIfAborted()
      chrome.permissions.onRemoved.addListener(removed)
      await verifyRoot(life)
      life.throwIfAborted()
      const binding = await bindPresentation(await frames(), root, host)
      life.throwIfAborted()
      const target = { tabId, documentIds: [binding.documentId] }
      await chrome.scripting.executeScript({ target, files: ['content.js'] })
      life.throwIfAborted()
      const [claim] = await chrome.scripting.executeScript({ target, func: () => window.presenterClaim?.() })
      if (!claim?.result || claim.documentId !== binding.documentId) throw Error()
      life.throwIfAborted()
      child = chrome.tabs.connect(tabId, { documentId: binding.documentId, name: claim.result })
      child.onDisconnect.addListener(failed)
      const send = channel(child)
      const dispatch = checkedDispatch({
        life,
        permitted: permission.contains,
        document: async () => {
          await verifyRoot(life)
          life.throwIfAborted()
          await binding.check(await frames())
        },
      })
      const request: Request = <T>(
        message: object,
        signal: AbortSignal,
        guard?: { expiresAt: number; allowed: () => boolean },
      ) => dispatch(signal, () => send<T>(message, signal), guard)
      life.throwIfAborted()
      await new Promise<void>((resolve) => {
        life.addEventListener(
          'abort',
          () => {
            binding.revoke()
            resolve()
          },
          { once: true },
        )
        ready(request)
      })
    } finally {
      chrome.permissions.onRemoved.removeListener(removed)
      child?.disconnect()
      owner.disconnect()
    }
  })
}
