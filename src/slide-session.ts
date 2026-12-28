import { phoneInput, type RelayOutput, relayOutput } from './slide-protocol'

export type Observation = Extract<RelayOutput, { type: 'observe' }>
export type SlideView = { slide: Observation; started: number; busy: boolean }
export type SlideStatus =
  | { kind: 'verify'; compare: string }
  | { kind: 'waiting' }
  | { kind: 'ready'; view: SlideView }
  | { kind: 'ended'; uncertain: boolean }
export interface SlideSession {
  move(delta: 1 | -1, revision: number): void
  close(): void
}
export function joinSlides(
  ws: WebSocket,
  code: string,
  valid: () => boolean,
  update: (state: SlideStatus) => void,
): SlideSession {
  let phase: 'opening' | 'joining' | 'confirming' | 'waiting' | 'live' | 'ended' = 'opening'
  let view: SlideView | undefined
  let pending = 0,
    started = 0
  const born = performance.now()
  const wall = Date.now()
  const now = () => Math.max(performance.now() - born, Date.now() - wall)
  let deadline = 10000,
    limit = 60000,
    heartbeat = Infinity,
    pong = Infinity
  let timer: ReturnType<typeof setTimeout>
  function close() {
    if (phase === 'ended') return
    phase = 'ended'
    const uncertain = !!pending
    view = undefined
    code = ''
    clearTimeout(timer)
    ws.removeEventListener('message', message)
    ws.removeEventListener('open', open)
    ws.removeEventListener('close', close)
    ws.removeEventListener('error', close)
    try {
      ws.close()
    } catch {}
    update({ kind: 'ended', uncertain })
  }
  function current() {
    if (phase === 'ended') return false
    if (!valid() || now() >= Math.min(deadline, limit, pong)) {
      close()
      return false
    }
    return true
  }
  function send(data: unknown) {
    if (!current()) return false
    try {
      if (ws.readyState !== 1) throw new Error()
      ws.send(JSON.stringify(phoneInput.parse(data)))
      return true
    } catch {
      close()
      return false
    }
  }
  function schedule() {
    clearTimeout(timer)
    if (!current()) return
    timer = setTimeout(
      () => {
        if (!current()) return
        if (now() >= heartbeat) {
          heartbeat = now() + 15000
          pong = now() + 10000
          if (!send({ type: 'ping' })) return
        }
        schedule()
      },
      Math.max(1, Math.min(deadline, limit, heartbeat, pong) - now()),
    )
  }
  function open() {
    if (!current()) return
    if (phase !== 'opening') return close()
    phase = 'joining'
    deadline = now() + 5000
    heartbeat = now() + 15000
    if (send({ type: 'join', code })) schedule()
    code = ''
  }
  function message(event: MessageEvent) {
    if (!current()) return
    try {
      if (typeof event.data !== 'string' || event.data.length > 16384) return close()
      const data = relayOutput.parse(JSON.parse(event.data))
      if (data.type === 'pong' && pong !== Infinity) pong = Infinity
      else if (phase === 'joining' && data.type === 'verify') {
        phase = 'confirming'
        deadline = limit
        update({ kind: 'verify', compare: data.compare })
      } else if (phase === 'confirming' && data.type === 'ready') {
        phase = 'waiting'
        started = performance.now()
        deadline = now() + 5000
        limit = now() + 14400000
        update({ kind: 'waiting' })
      } else if ((phase === 'waiting' || phase === 'live') && data.type === 'observe') {
        const last = view?.slide
        const ack = last?.ack ?? 0
        if (
          data.revision !== (last?.revision ?? 0) + 1 ||
          (last && data.total !== last.total) ||
          (data.ack !== ack && (!pending || data.ack !== pending))
        )
          return close()
        if (data.ack === pending || !pending) {
          pending = 0
          deadline = Infinity
        }
        phase = 'live'
        view = { slide: data, started, busy: !!pending }
        update({ kind: 'ready', view })
      } else return close()
      schedule()
    } catch {
      close()
    }
  }
  function move(delta: 1 | -1, revision: number) {
    if (!current() || !view || pending || phase !== 'live') return
    const { slide } = view
    if (slide.revision !== revision || slide.page + delta < 1 || slide.page + delta > slide.total) return
    pending = slide.ack + 1
    deadline = now() + 5000
    view = { ...view, busy: true }
    if (send({ type: 'move', revision, page: slide.page, delta })) {
      schedule()
      update({ kind: 'ready', view })
    }
  }
  ws.addEventListener('open', open)
  ws.addEventListener('message', message)
  ws.addEventListener('close', close)
  ws.addEventListener('error', close)
  if (ws.readyState === 1) open()
  else schedule()
  return { move, close }
}
