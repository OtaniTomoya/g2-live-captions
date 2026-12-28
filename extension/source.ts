import type { SlideSource } from '../src/presenter-session'
import type { controls } from './controls'

type Slide = ReturnType<ReturnType<typeof controls>['snapshot']>
export function source(
  request: <T>(message: object, signal: AbortSignal) => Promise<T>,
  total: number,
  pages?: string[],
): SlideSource {
  function display(raw: Slide) {
    if (
      total !== raw.total ||
      (pages && pages.length !== total) ||
      !Number.isInteger(raw.page) ||
      raw.page < 1 ||
      raw.page > total
    )
      throw Error()
    return { ...raw, notes: pages ? (pages[raw.page - 1] ?? '') : raw.notes }
  }
  return {
    async read(signal) {
      return display(await request<Slide>({ kind: 'read' }, signal))
    },
    async move(expected, delta, signal, guard) {
      const raw = pages ? { ...expected, notes: '' } : expected
      if (signal.aborted || !guard.allowed() || Date.now() >= guard.expiresAt) throw Error()
      const result = await request<{ kind: 'sent' } | { kind: 'skipped'; slide: Slide }>(
        { kind: 'move', expected: raw, delta, until: guard.expiresAt },
        signal,
      )
      return result.kind === 'sent' ? result : { kind: 'skipped', slide: display(result.slide) }
    },
  }
}
export function channel(port: chrome.runtime.Port) {
  let serial = 0
  return function request<T>(message: object, signal: AbortSignal) {
    return new Promise<T>((resolve, reject) => {
      signal.throwIfAborted()
      const id = ++serial
      const timer = setTimeout(cancel, 24000)
      function cleanup() {
        clearTimeout(timer)
        port.onMessage.removeListener(reply)
        signal.removeEventListener('abort', cancel)
      }
      function cancel() {
        cleanup()
        reject(Error())
      }
      function reply(data: { id: number; value: T }) {
        if (data.id !== id) return
        cleanup()
        resolve(data.value)
      }
      port.onMessage.addListener(reply)
      signal.addEventListener('abort', cancel, { once: true })
      try {
        port.postMessage({ ...message, id })
      } catch {
        cancel()
      }
    })
  }
}
