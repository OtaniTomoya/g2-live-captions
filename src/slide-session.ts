import { createActor, createMachine } from 'xstate'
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
  let view: SlideView | undefined
  let pending = 0,
    started = 0
  const born = performance.now()
  const wall = Date.now()
  const now = () => Math.max(performance.now() - born, Date.now() - wall)
  // Timers may be suspended in a WebView. Check elapsed time on I/O as well.
  let deadline = 10000,
    limit = 60000,
    pong = Infinity
  const actor = createActor(
    createMachine(
      {
        id: 'slides',
        initial: 'opening',
        on: { close: '.ended' },
        states: {
          opening: { after: { 10000: '#slides.ended' }, on: { open: 'connected' } },
          connected: {
            type: 'parallel',
            states: {
              lifetime: {
                initial: 'pairing',
                states: {
                  pairing: { after: { pairingTime: '#slides.ended' }, on: { ready: 'presenting' } },
                  presenting: { after: { 14400000: '#slides.ended' } },
                },
              },
              flow: {
                initial: 'joining',
                states: {
                  joining: { after: { 5000: '#slides.ended' }, on: { verify: 'confirming' } },
                  confirming: { on: { ready: 'waiting' } },
                  waiting: { after: { 5000: '#slides.ended' }, on: { observe: 'live' } },
                  live: { on: { observe: 'live', move: 'moving' } },
                  moving: { after: { 5000: '#slides.ended' }, on: { observe: 'moving', ack: 'live' } },
                },
              },
              heartbeat: {
                initial: 'idle',
                states: {
                  idle: { after: { 15000: 'checking' } },
                  checking: {
                    entry: () => {
                      if (current()) {
                        pong = now() + 10000
                        send({ type: 'ping' })
                      }
                    },
                    after: { 10000: '#slides.ended' },
                    on: { pong: 'rest' },
                  },
                  rest: { after: { remaining: 'checking' } },
                },
              },
            },
          },
          ended: { type: 'final' },
        },
      },
      { delays: { pairingTime: () => Math.max(0, 60000 - now()), remaining: () => Math.max(0, pong + 5000 - now()) } },
    ),
  )
  function close() {
    actor.send({ type: 'close' })
  }
  function cleanup() {
    const uncertain = !!pending
    view = undefined
    code = ''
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
    if (actor.getSnapshot().status !== 'active') return false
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
  function transition(type: string) {
    if (!current()) return false
    if (!actor.getSnapshot().can({ type })) {
      close()
      return false
    }
    actor.send({ type })
    return true
  }
  function open() {
    if (!transition('open')) return
    deadline = now() + 5000
    send({ type: 'join', code })
    code = ''
  }
  function message(event: MessageEvent) {
    if (!current()) return
    try {
      if (typeof event.data !== 'string' || event.data.length > 16384) return close()
      const data = relayOutput.parse(JSON.parse(event.data))
      if (data.type === 'pong') {
        if (transition('pong')) pong = Infinity
      } else if (data.type === 'verify') {
        if (!transition('verify')) return
        deadline = limit
        update({ kind: 'verify', compare: data.compare })
      } else if (data.type === 'ready') {
        if (!actor.getSnapshot().matches({ connected: { flow: 'confirming' } })) return close()
        if (!transition('ready')) return
        started = performance.now()
        deadline = now() + 5000
        limit = now() + 14400000
        update({ kind: 'waiting' })
      } else if (data.type === 'observe') {
        const last = view?.slide
        const ack = last?.ack ?? 0
        if (
          data.revision !== (last?.revision ?? 0) + 1 ||
          (last && data.total !== last.total) ||
          (data.ack !== ack && (!pending || data.ack !== pending))
        )
          return close()
        if (!transition(pending && data.ack === pending ? 'ack' : 'observe')) return
        if (data.ack === pending || !pending) {
          pending = 0
          deadline = Infinity
        }
        view = { slide: data, started, busy: !!pending }
        update({ kind: 'ready', view })
      } else return close()
    } catch {
      close()
    }
  }
  function move(delta: 1 | -1, revision: number) {
    if (!current() || !view || pending) return
    const { slide } = view
    if (slide.revision !== revision || slide.page + delta < 1 || slide.page + delta > slide.total) return
    if (!transition('move')) return
    pending = slide.ack + 1
    deadline = now() + 5000
    view = { ...view, busy: true }
    if (send({ type: 'move', revision, page: slide.page, delta }) && current()) {
      update({ kind: 'ready', view })
    }
  }
  actor.subscribe({ complete: cleanup })
  actor.start()
  ws.addEventListener('open', open)
  ws.addEventListener('message', message)
  ws.addEventListener('close', close)
  ws.addEventListener('error', close)
  if (ws.readyState === 1) open()
  else current()
  return { move, close }
}
