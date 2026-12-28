import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { type PresenterStatus, presentSlides, type SlideSource } from '../src/presenter-session'

const key = 'g2sl_' + 'b'.repeat(43)
const offer = { type: 'offer', code: '12345678' }
const verify = { type: 'verify', compare: '654321' }
const ready = { type: 'ready' }
const first = { page: 1, total: 3, notes: '冒頭' }
const second = { page: 2, total: 3, notes: '続き' }
const move = { type: 'move', page: 1, revision: 1, id: 1, delta: 1 }
beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
})
function start() {
  const ws = Object.assign(new EventTarget(), { readyState: 1, send: vi.fn(), close: vi.fn() })
  const states: PresenterStatus[] = []
  const valid = vi.fn(() => true)
  const read = vi.fn<SlideSource['read']>(async () => first)
  const dispatch = vi.fn<SlideSource['move']>(async () => ({ kind: 'sent' as const }))
  const pc = presentSlides(ws as unknown as WebSocket, key, valid, { read, move: dispatch }, (event) =>
    states.push(event),
  )
  const receive = (data: unknown) => ws.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }))
  const last = () => states.at(-1)
  const frames = () => ws.send.mock.calls.map(([raw]) => JSON.parse(raw))
  return { pc, receive, valid, read, dispatch, last, frames, ws }
}
async function paired() {
  const s = start()
  s.receive(offer)
  s.receive(verify)
  expect(s.read).not.toHaveBeenCalled()
  s.pc.approve(verify.compare)
  expect(s.read).not.toHaveBeenCalled()
  s.receive(ready)
  await vi.advanceTimersByTimeAsync(0)
  expect(s.frames().at(-1)).toEqual({ ...first, type: 'observe', revision: 1, ack: 0 })
  return s
}
it('refuses mismatched confirmation without relaying deck contents', () => {
  const s = start()
  s.receive(offer)
  s.receive(verify)
  s.pc.approve('000000')
  s.receive(ready)
  expect(s.frames()).toEqual([{ type: 'start', key }])
  expect(s.last()).toEqual({ kind: 'ended', uncertain: false })
  expect(s.read).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})
it.each([ready, move, verify, { type: 'pong' }, null])('closes on wrong phase %#', (data) => {
  const s = start()
  s.receive(data)
  expect(s.ws.close).toHaveBeenCalledOnce()
  expect(s.dispatch).not.toHaveBeenCalled()
})
it('refuses approval after sleep even before the timer fires', () => {
  const s = start()
  s.receive(offer)
  s.receive(verify)
  vi.setSystemTime(Date.now() + 61000)
  s.pc.approve(verify.compare)
  expect(s.ws.close).toHaveBeenCalledOnce()
  expect(s.frames()).toHaveLength(1)
})
it('reports uncertain on disconnect during an action and ignores its late result', async () => {
  const s = await paired()
  let complete: () => void = () => {}
  s.dispatch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = () => resolve({ kind: 'skipped', slide: second })
      }),
  )
  s.receive(move)
  s.receive({ type: 'permit', id: 1, remaining: 4800 })
  await vi.advanceTimersByTimeAsync(0)
  expect(s.dispatch).toHaveBeenCalledOnce()
  s.ws.dispatchEvent(new Event('close'))
  complete()
  await vi.advanceTimersByTimeAsync(10000)
  expect(s.last()).toEqual({ kind: 'ended', uncertain: true })
  expect(s.frames()).toHaveLength(4)
  expect(vi.getTimerCount()).toBe(0)
})
it('acknowledges a skipped click with the observed slide', async () => {
  const s = await paired()
  s.dispatch.mockResolvedValueOnce({ kind: 'skipped', slide: second })
  s.receive(move)
  s.receive({ type: 'permit', id: 1, remaining: 4800 })
  await vi.advanceTimersByTimeAsync(0)
  expect(s.frames().at(-1)).toEqual({ ...second, type: 'observe', revision: 2, ack: 1 })
  s.pc.close()
})
it('never replays a click while waiting for a changed position', async () => {
  const s = await paired()
  s.receive(move)
  s.receive({ type: 'permit', id: 1, remaining: 4800 })
  await vi.advanceTimersByTimeAsync(5001)
  expect(s.dispatch).toHaveBeenCalledOnce()
  expect(s.last()).toEqual({ kind: 'ended', uncertain: true })
  expect(s.frames()).toHaveLength(4)
})
it('does not dispatch a duplicate command', async () => {
  const s = await paired()
  s.receive(move)
  s.receive({ type: 'permit', id: 1, remaining: 4800 })
  await vi.advanceTimersByTimeAsync(0)
  s.receive(move)
  s.receive({ type: 'permit', id: 1, remaining: 4800 })
  expect(s.dispatch).toHaveBeenCalledOnce()
  expect(s.ws.close).toHaveBeenCalledOnce()
})
it('does not click after ownership is lost', async () => {
  const s = await paired()
  s.valid.mockReturnValue(false)
  s.receive(move)
  s.receive({ type: 'permit', id: 1, remaining: 4800 })
  expect(s.dispatch).not.toHaveBeenCalled()
  expect(s.ws.close).toHaveBeenCalledOnce()
})
it('discards a stale read which finishes after dispatch', async () => {
  const s = await paired()
  let finish = () => {}
  s.read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ ...first, page: 3 })
      }),
  )
  await vi.advanceTimersByTimeAsync(300)
  s.receive(move)
  s.receive({ type: 'permit', id: 1, remaining: 4800 })
  await vi.advanceTimersByTimeAsync(0)
  finish()
  s.read.mockResolvedValue(second)
  await vi.advanceTimersByTimeAsync(300)
  expect(s.frames().slice(4)).toEqual([{ ...second, type: 'observe', revision: 2, ack: 1 }])
  s.pc.close()
})
it('does not dispatch against an earlier revision after manual movement', async () => {
  const s = await paired()
  s.read.mockResolvedValue(second)
  await vi.advanceTimersByTimeAsync(300)
  s.receive(move)
  s.receive({ type: 'permit', id: 1, remaining: 4800 })
  await vi.advanceTimersByTimeAsync(0)
  expect(s.dispatch).not.toHaveBeenCalled()
  expect(s.frames().at(-1)).toEqual({ ...second, type: 'observe', revision: 3, ack: 1 })
  s.pc.close()
})
it('clears codes on every transition and never publishes the key', async () => {
  const s = start()
  s.receive(offer)
  expect(s.last()).toEqual({ kind: 'offer', code: offer.code })
  s.receive(verify)
  expect(s.last()).toEqual({ kind: 'verify', compare: verify.compare })
  s.pc.approve(verify.compare)
  expect(s.last()).toEqual({ kind: 'waiting' })
  s.receive(ready)
  await vi.advanceTimersByTimeAsync(0)
  expect(s.last()).toEqual({ kind: 'live', page: 1, total: 3 })
  s.pc.close()
})
it('reports uncertainty when a different page appears during dispatch', async () => {
  const s = await paired()
  s.read.mockResolvedValue({ ...second, page: 3 })
  s.receive(move)
  s.receive({ type: 'permit', id: 1, remaining: 4800 })
  await vi.advanceTimersByTimeAsync(301)
  expect(s.last()).toEqual({ kind: 'ended', uncertain: true })
  expect(s.frames()).toHaveLength(4)
})
it.each([
  { ...second, notes: 'https://example.invalid/' },
  { ...second, total: 4 },
])('stops before forwarding an unsafe or inconsistent observation %#', async (slide) => {
  const s = await paired()
  s.read.mockResolvedValue(slide)
  await vi.advanceTimersByTimeAsync(300)
  expect(s.last()).toEqual({ kind: 'ended', uncertain: false })
  expect(s.frames()).toHaveLength(3)
})
it('finishes on failure to inspect the document', async () => {
  const s = await paired()
  s.read.mockRejectedValueOnce(Error())
  await vi.advanceTimersByTimeAsync(300)
  expect(s.ws.close).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})
it('stops after losing the heartbeat while still awaiting approval', () => {
  const s = start()
  s.receive(offer)
  vi.advanceTimersByTime(15000)
  expect(s.frames().at(-1)).toEqual({ type: 'ping' })
  vi.advanceTimersByTime(10000)
  expect(s.ws.close).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})
it('does not act on a delayed command without fresh confirmation from the relay', async () => {
  const s = await paired()
  vi.setSystemTime(Date.now() + 6000)
  s.receive(move)
  await vi.advanceTimersByTimeAsync(0)
  expect(s.dispatch).not.toHaveBeenCalled()
  expect(s.frames().at(-1)).toEqual({ type: 'check', id: 1 })
  s.ws.dispatchEvent(new Event('close'))
  expect(s.dispatch).not.toHaveBeenCalled()
})
it('subtracts transit time from the relay allowance', async () => {
  const s = await paired()
  s.receive(move)
  vi.setSystemTime(Date.now() + 800)
  s.receive({ type: 'permit', id: 1, remaining: 799 })
  expect(s.dispatch).not.toHaveBeenCalled()
  expect(s.ws.close).toHaveBeenCalledOnce()
})
it.each(['sleep', 'exit'])('rechecks at the actual point of action after %s', async (cause) => {
  const s = await paired()
  let allowed = true
  s.dispatch.mockImplementationOnce(async (_expected, _delta, signal, guard) => {
    await Promise.resolve()
    if (cause === 'sleep') vi.setSystemTime(Date.now() + 5100)
    else s.valid.mockReturnValue(false)
    allowed = guard ? guard.allowed() : !signal.aborted
    return { kind: 'sent' as const }
  })
  s.receive(move)
  s.receive({ type: 'permit', id: 1, remaining: 4800 })
  await vi.advanceTimersByTimeAsync(0)
  expect(allowed).toBe(false)
  expect(s.last()).toEqual({ kind: 'ended', uncertain: true })
})
