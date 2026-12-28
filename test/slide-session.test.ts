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
it('does not publish a busy view after ownership expires during dispatch', () => {
  const { ws, session, receive, valid, last } = start()
  receive(verify)
  receive(ready)
  receive(initial)
  ws.send.mockImplementationOnce(() => valid.mockReturnValue(false))
  session.move(1, 1)
  expect(last()).toEqual({ kind: 'ended', uncertain: true })
  expect(vi.getTimerCount()).toBe(0)
})
it('keeps the original move timeout across a crossing observation and pong', () => {
  const { session, receive, last } = start()
  receive(verify)
  receive(ready)
  receive(initial)
  vi.advanceTimersByTime(14000)
  session.move(1, 1)
  vi.advanceTimersByTime(4900)
  receive({ type: 'pong' })
  receive({ ...initial, revision: 2 })
  expect(last()).toMatchObject({ kind: 'ready', view: { busy: true } })
  vi.advanceTimersByTime(100)
  expect(last()).toEqual({ kind: 'ended', uncertain: true })
  expect(vi.getTimerCount()).toBe(0)
})
it('keeps the ping cadence after a delayed pong and cancels all timers on close', () => {
  const { receive, ws, session } = start()
  receive(verify)
  receive(ready)
  receive(initial)
  vi.advanceTimersByTime(23000)
  receive({ type: 'pong' })
  vi.advanceTimersByTime(6999)
  expect(ws.send).toHaveBeenCalledTimes(2)
  vi.advanceTimersByTime(1)
  expect(ws.send).toHaveBeenCalledTimes(3)
  receive({ ...initial, revision: 2 })
  expect(ws.close).not.toHaveBeenCalled()
  session.close()
  expect(vi.getTimerCount()).toBe(0)
})
