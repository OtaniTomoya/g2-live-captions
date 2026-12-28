import { type Binding, controls } from './controls'
import { childIndex, frameGuard } from './frame-host'
import { frameHost, frameOrigin, sharePoint } from './frames'
import { bindDeck } from './site'

declare global {
  interface Window {
    presenterClaim?: () => string | undefined
    presenterStop?: () => void
  }
}
window.presenterStop?.()
const embedded = window.top !== window
function currentDeck() {
  if (!embedded) return bindDeck(location.href)
  const host = frameHost()
  if (!host || frameOrigin(location.href) !== host || window.parent !== window.top) throw Error()
  const original = location.href
  return {
    site: 'PowerPoint',
    revoke: () => {},
    check(next: string) {
      if (next !== original) throw Error()
    },
  }
}
const deck = currentDeck()
const inspect = frameGuard()
const owner = crypto.randomUUID()
let claimed = false,
  closed = false,
  port: chrome.runtime.Port | undefined
let timer = setTimeout(stop, 15000)
let picking: AbortController | undefined
let selected: ReturnType<typeof controls> | undefined
function valid() {
  if (closed || !port || window.presenterStop !== stop) throw Error()
  deck.check(location.href)
}
function stop() {
  closed = true
  clearTimeout(timer)
  picking?.abort()
  deck.revoke()
  chrome.runtime.onConnect.removeListener(connect)
  removeEventListener('pagehide', stop)
  port?.disconnect()
  if (window.presenterStop === stop) {
    delete window.presenterClaim
    delete window.presenterStop
  }
}
function pick(kind: Binding, id: number) {
  const controller = new AbortController()
  picking = controller
  const done = (ok: boolean) => {
    controller.abort()
    picking = undefined
    clearTimeout(timer)
    port?.postMessage({ id, value: ok })
  }
  timer = setTimeout(() => done(false), 20000)
  addEventListener(
    'keydown',
    (e) => {
      if (!e.isTrusted || e.repeat || !e.altKey || e.code !== 'KeyS') return
      e.stopImmediatePropagation()
      e.preventDefault()
      try {
        const el = Array.from(document.querySelectorAll(':hover'))
          .reverse()
          .find((node) => node instanceof HTMLElement)
        if (!selected || !(el instanceof HTMLElement)) throw Error()
        selected.pick(kind, el)
        done(true)
      } catch {
        done(false)
      }
    },
    { capture: true, signal: controller.signal },
  )
}
function connect(p: chrome.runtime.Port) {
  if (p.name !== owner || !claimed || port || closed) return
  clearTimeout(timer)
  port = p
  p.onDisconnect.addListener(stop)
  p.onMessage.addListener((msg) => {
    try {
      valid()
      const reply = (value: unknown) => p.postMessage({ id: msg.id, value })
      if (picking) throw Error()
      if (msg.kind === 'parent' && !embedded && !selected) reply(sharePoint(location.href) ? 'PowerPoint' : false)
      else if (msg.kind === 'inspect' && !embedded && !selected) {
        inspect(msg.index, msg.focus, msg.point)
        reply(true)
      } else if (msg.kind === 'locate' && embedded) {
        reply({ index: childIndex(), point: msg.delta ? selected?.center(msg.delta) : undefined })
      } else if (embedded && (msg.kind === 'preview' || msg.field === 'notes')) throw Error()
      else if (msg.kind === 'setup' && !selected) {
        selected = controls(valid, msg.total ?? undefined)
        reply(deck.site)
      } else if (!selected) throw Error()
      else if (msg.kind === 'pick') pick(msg.field, msg.id)
      else if (msg.kind === 'prepare') reply(true)
      else if (msg.kind === 'preview') reply(selected.snapshot(true))
      else if (msg.kind === 'read') reply(selected.snapshot())
      else if (msg.kind === 'move' && (msg.delta === 1 || msg.delta === -1)) {
        if (embedded) {
          const point = selected.center(msg.delta)
          if (
            childIndex() !== msg.index ||
            point.x !== msg.point.x ||
            point.y !== msg.point.y ||
            point.width !== msg.point.width ||
            point.height !== msg.point.height
          )
            throw Error()
        }
        reply(selected.move(msg.expected, msg.delta, msg.until))
      } else throw Error()
    } catch {
      stop()
    }
  })
}
window.presenterStop = stop
window.presenterClaim = () => {
  if (claimed || closed) return
  claimed = true
  return owner
}
addEventListener('pagehide', stop)
chrome.runtime.onConnect.addListener(connect)
