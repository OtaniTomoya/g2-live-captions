import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { joinSlides, type SlideStatus } from '../src/slide-session'

const verify = { type: 'verify', compare: '123456' }
const ready = { type: 'ready' }
const initial = { type: 'observe', notes: '合成', page: 1, total: 2, revision: 1, ack: 0 }
function start(open = true) {
  const ws = Object.assign(new EventTarget(), { readyState: open ? 1 : 0, send: vi.fn(), close: vi.fn() })
  const states: SlideStatus[] = []
  const valid = vi.fn(() => true)
  const session = joinSlides(ws as unknown as WebSocket, '12345678', valid, (s) => states.push(s))
  const receive = (data: unknown) => ws.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }))
  const last = () => states.at(-1)
  return { ws, states, session, valid, receive, last }
}
beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})
it.each([[], [verify], [verify, ready], [verify, ready, initial]])(
  'bounds handshake and heartbeat stage %#',
  (...events) => {
    const { ws, receive, last } = start()
    for (const event of events) receive(event)
    vi.advanceTimersByTime(60001)
    expect(last()).toEqual({ kind: 'ended', uncertain: false })
    expect(ws.close).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  },
)
it('does not join when opening stalls, even after late open', () => {
  const { ws } = start(false)
  vi.advanceTimersByTime(10000)
  ws.dispatchEvent(new Event('open'))
  expect(ws.close).toHaveBeenCalledOnce()
  expect(ws.send).not.toHaveBeenCalled()
})
it('reports a pending move after sleep and ignores late acknowledgments', () => {
  const { ws, session, receive, last, states } = start()
  receive(verify)
  receive(ready)
  receive(initial)
  session.move(1, 1)
  vi.setSystemTime(Date.now() + 5001)
  receive({ ...initial, ack: 1, revision: 2, page: 2 })
  expect(last()).toEqual({ kind: 'ended', uncertain: true })
  const count = states.length
  session.move(1, 1)
  receive(initial)
  vi.advanceTimersByTime(60000)
  expect(ws.send).toHaveBeenCalledTimes(2)
  expect(states).toHaveLength(count)
})
it.each([initial, ready, { type: 'offer', code: '12345678' }, { type: 'pong' }, null])(
  'rejects wrong role or stage %#',
  (data) => {
    const { receive, last } = start()
    receive(data)
    expect(last()?.kind).toBe('ended')
  },
)
it('cannot extend the pairing deadline with heartbeat replies', () => {
  const { receive, ws, last } = start()
  receive(verify)
  for (let n = 0; n < 3; n++) {
    vi.advanceTimersByTime(15000)
    expect(ws.send).toHaveBeenLastCalledWith('{"type":"ping"}')
    receive({ type: 'pong' })
  }
  vi.advanceTimersByTime(15000)
  expect(last()?.kind).toBe('ended')
})
it('rechecks ownership immediately before moving', () => {
  const { receive, valid, ws, session } = start()
  receive(verify)
  receive(ready)
  receive(initial)
  valid.mockReturnValue(false)
  session.move(1, 1)
  expect(ws.send).toHaveBeenCalledOnce()
  expect(ws.close).toHaveBeenCalledOnce()
})
