import { createActor, createMachine, fromPromise } from 'xstate'
import { presenterInput, type RelayOutput, relayOutput } from './slide-protocol'

type Move = Extract<RelayOutput, { type: 'move' }>
type Observation = Extract<RelayOutput, { type: 'observe' }>
type Slide = Pick<Observation, 'page' | 'total' | 'notes'>
export interface SlideSource {
  read(signal: AbortSignal): Promise<Slide>
  move(
    expected: Slide,
    delta: 1 | -1,
    signal: AbortSignal,
    guard: { expiresAt: number; allowed: () => boolean },
  ): Promise<{ kind: 'skipped'; slide: Slide } | { kind: 'sent' }>
}
export type PresenterStatus =
  | { kind: 'offer'; code: string }
  | { kind: 'verify'; compare: string }
  | { kind: 'waiting' }
  | { kind: 'live'; page: number; total: number }
  | { kind: 'ended'; uncertain: boolean }

export function presentSlides(
  ws: WebSocket,
  key: string,
  valid: () => boolean,
  source: SlideSource,
  update: (state: PresenterStatus) => void,
) {
  const born = performance.now(),
    wall = Date.now()
  const now = () => Math.max(performance.now() - born, Date.now() - wall)
  let deadline = 10000,
    limit = Infinity,
    pong = Infinity,
    compare = ''
  let requested = 0
  let last: Observation | undefined, pending: Move | undefined
  const finish = '#presenter.ended'
  const read = fromPromise(async ({ signal }) => {
    if (!current()) return
    const slide = await source.read(signal)
    if (!signal.aborted && current()) publish(slide)
  })
  const dispatch = fromPromise(async ({ signal }) => {
    if (!last || !pending || !current()) return
    const result =
      pending.revision === last.revision
        ? await source.move({ page: last.page, total: last.total, notes: last.notes }, pending.delta, signal, {
            expiresAt: Date.now() + Math.max(0, deadline - now()),
            allowed: () => !signal.aborted && current() && ws.readyState === 1,
          })
        : { kind: 'skipped' as const, slide: await source.read(signal) }
    if (!signal.aborted && current() && result.kind === 'skipped') publish(result.slide, true)
  })
  const actor = createActor(
    createMachine(
      {
        id: 'presenter',
        initial: 'opening',
        on: { close: '.ended' },
        states: {
          opening: { after: { 10000: finish }, on: { open: 'connected' } },
          connected: {
            type: 'parallel',
            states: {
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
                    after: { 10000: finish },
                    on: { pong: 'rest' },
                  },
                  rest: { after: { remaining: 'checking' } },
                },
              },
              flow: {
                initial: 'request',
                states: {
                  request: { after: { 5000: finish }, on: { offer: 'pairing' } },
                  pairing: {
                    initial: 'offered',
                    after: { 60000: finish },
                    states: {
                      offered: { on: { verify: 'compare' } },
                      compare: { on: { approve: 'approval' } },
                      approval: { after: { 5000: finish }, on: { ready: '#presenter.connected.flow.active' } },
                    },
                  },
                  active: {
                    initial: 'reading',
                    after: { 14400000: finish },
                    on: { move: '.checking' },
                    states: {
                      reading: { invoke: { src: read, onDone: 'pause', onError: finish }, after: { timeout: finish } },
                      pause: { after: { pauseTime: 'reading' } },
                      checking: { after: { timeout: finish }, on: { permit: 'dispatching' } },
                      dispatching: {
                        invoke: { src: dispatch, onDone: 'pause', onError: finish },
                        after: { timeout: finish },
                      },
                    },
                  },
                },
              },
            },
          },
          ended: { type: 'final' },
        },
      },
      {
        delays: {
          timeout: () => Math.max(1, Math.min(4500, deadline - now())),
          pauseTime: () => Math.max(1, Math.min(300, deadline - now())),
          remaining: () => Math.max(0, pong + 5000 - now()),
        },
      },
    ),
  )
  function close() {
    actor.send({ type: 'close' })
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
    if (!current()) return
    try {
      const frame = JSON.stringify(presenterInput.parse(data))
      if (ws.readyState !== 1 || frame.length > 16384) throw Error()
      ws.send(frame)
    } catch {
      close()
    }
  }
  function transition(type: string) {
    if (!current()) return false
    if (!actor.getSnapshot().can({ type })) {
      close()
      return false
    }
    actor.send({ type })
    return current()
  }
  function publish(slide: Slide, skipped = false) {
    const { page, total, notes } = slide
    if (last && last.total !== total) return close()
    if (!skipped && last?.page === page && (pending || last.notes === notes)) return
    if (!skipped && pending && page !== pending.page + pending.delta) return close()
    const frame: Observation = {
      type: 'observe',
      page,
      total,
      notes,
      revision: (last?.revision ?? 0) + 1,
      ack: pending?.id ?? last?.ack ?? 0,
    }
    send(frame)
    if (!current()) return
    last = frame
    pending = undefined
    deadline = Infinity
    update({ kind: 'live', page, total })
  }
  function open() {
    if (!transition('open')) return
    deadline = now() + 5000
    send({ type: 'start', key })
    key = ''
  }
  function approve(value: string) {
    if (!compare || value !== compare) return close()
    if (!transition('approve')) return
    deadline = now() + 5000
    send({ type: 'approve', compare })
    compare = ''
    if (current()) update({ kind: 'waiting' })
  }
  function message(event: MessageEvent) {
    if (!current()) return
    try {
      if (typeof event.data !== 'string' || event.data.length > 16384) return close()
      const data = relayOutput.parse(JSON.parse(event.data))
      if (data.type === 'move') {
        if (
          !last ||
          pending ||
          data.id !== last.ack + 1 ||
          data.revision > last.revision ||
          (data.revision === last.revision && data.page !== last.page) ||
          data.page + data.delta < 1 ||
          data.page + data.delta > last.total
        )
          return close()
        pending = data
        requested = now()
        deadline = requested + 4500
        if (transition('move')) send({ type: 'check', id: data.id })
        return
      }
      if (data.type === 'permit') {
        if (!pending || pending.id !== data.id || ws.readyState !== 1) return close()
        deadline = Math.min(deadline, requested + data.remaining)
        transition('permit')
        return
      }
      if (data.type === 'ready') {
        limit = now() + 14400000
        deadline = now() + 4500
      }
      if (!transition(data.type)) return
      switch (data.type) {
        case 'offer':
          limit = now() + 60000
          deadline = Infinity
          update({ kind: 'offer', code: data.code })
          break
        case 'verify':
          compare = data.compare
          update({ kind: 'verify', compare })
          break
        case 'ready':
          break
        case 'pong':
          pong = Infinity
          break
        default:
          close()
      }
    } catch {
      close()
    }
  }
  actor.subscribe({
    complete: () => {
      key = compare = ''
      last = undefined
      ws.removeEventListener('open', open)
      ws.removeEventListener('message', message)
      ws.removeEventListener('close', close)
      ws.removeEventListener('error', close)
      try {
        ws.close()
      } catch {}
      update({ kind: 'ended', uncertain: !!pending })
    },
  })
  actor.start()
  ws.addEventListener('open', open)
  ws.addEventListener('message', message)
  ws.addEventListener('close', close)
  ws.addEventListener('error', close)
  if (ws.readyState === 1) open()
  else current()
  return { approve, close }
}
