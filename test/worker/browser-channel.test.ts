import { reset } from 'cloudflare:test'
import { env as bindings } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import { browserChannel, type ChannelStatus } from '../../src/browser-channel'
import worker, { BrowserRelay, type Env } from '../../worker/browser'
import { jpeg } from '../browser-jpeg'

const env = bindings as Env
const sockets = new Set<WebSocket>()
async function open(origin: string) {
  const response = await worker.fetch(
    new Request(env.SERVICE_ORIGIN + '/browser', {
      headers: { Origin: origin, Upgrade: 'websocket', 'CF-Connecting-IP': '192.0.2.1' },
    }),
    env,
  )
  expect(response.status).toBe(101)
  const ws = response.webSocket!
  ws.binaryType = 'arraybuffer'
  // Inbound Worker pairs lack the browser's client URL.
  Object.defineProperty(ws, 'url', { value: env.SERVICE_ORIGIN.replace('https:', 'wss:') + '/browser' })
  ws.accept()
  sockets.add(ws)
  return ws
}
afterEach(async () => {
  vi.restoreAllMocks()
  for (const ws of sockets) ws.close(1000)
  sockets.clear()
  await reset()
})

async function pair(accept: (image: ArrayBuffer, signal: AbortSignal) => Promise<boolean>) {
  const pc: ChannelStatus[] = [],
    app: ChannelStatus[] = []
  const socket = await open(env.EXTENSION_ORIGIN)
  const start = browserChannel(
    socket,
    env.SERVICE_ORIGIN,
    { kind: 'browser', key: env.BROWSER_KEY },
    () => true,
    (s) => pc.push(s),
  )
  await expect.poll(() => pc.at(-1)?.kind).toBe('offer')
  const offer = pc.at(-1)
  if (offer?.kind !== 'offer') throw Error()
  const join = browserChannel(
    await open(env.APP_ORIGIN),
    env.SERVICE_ORIGIN,
    { kind: 'phone', code: offer.code, accept },
    () => true,
    (s) => app.push(s),
  )
  await expect.poll(() => app.at(-1)?.kind).toBe('verify')
  const verify = app.at(-1)
  if (verify?.kind !== 'verify') throw Error()
  expect(verify.compare).toMatch(/^[0-9a-f]{32}$/)
  expect(pc.at(-1)).toEqual(verify)
  return { socket, start, join, pc, app, compare: verify.compare }
}
it.each([true, false])('binds the local approval to the displayed comparison, browser first %s', async (first) => {
  const received: ArrayBuffer[] = []
  const { start, join, pc, app, compare } = await pair(async (image) => {
    received.push(image)
    return true
  })
  const [a, b] = first ? [start, join] : [join, start]
  a.approve(compare)
  expect(start.send(jpeg(), async () => true)).toBe(false)
  b.approve(compare)
  for (const states of [pc, app]) await expect.poll(() => states.at(-1)?.kind).toBe('ready')
  for (const id of [1, 2]) {
    const bytes = jpeg()
    expect(start.send(bytes, async () => true)).toBe(true)
    expect(start.send(bytes, async () => true)).toBe(false)
    await expect.poll(() => pc.at(-1)).toEqual({ kind: 'ready', received: id })
    expect(received).toHaveLength(id)
    expect(received[id - 1]).toEqual(bytes)
  }
  join.close()
  await expect.poll(() => pc.at(-1)?.kind).toBe('ended')
})
it('drops a sealed frame if the sender loses its tab', async () => {
  let calls = 0
  const { start, join, pc, app, compare } = await pair(async () => {
    calls++
    return true
  })
  start.approve(compare)
  join.approve(compare)
  await expect.poll(() => pc.at(-1)?.kind).toBe('ready')
  expect(start.send(jpeg(), async () => false)).toBe(true)
  for (const states of [pc, app]) await expect.poll(() => states.at(-1)?.kind).toBe('ended')
  expect(calls).toBe(0)
})

it.each(['browser', 'phone'])('closes on a mismatching %s confirmation', async (kind) => {
  const { start, join, pc, app, compare } = await pair(async () => true)
  const mismatch = (compare.startsWith('a') ? 'b' : 'a') + compare.slice(1)
  const side = kind === 'browser' ? start : join
  side.approve(mismatch)
  for (const states of [pc, app]) {
    await expect.poll(() => states.at(-1)?.kind).toBe('ended')
    expect(states.some((s) => s.kind === 'ready')).toBe(false)
  }
})

it.each(['decline', 'exit', 'error'])('does not acknowledge an image after %s', async (kind) => {
  let resolve!: (accept: boolean) => void
  let active: AbortSignal | undefined
  const pending = new Promise<boolean>((r) => {
    resolve = r
  })
  const { start, join, pc, app, compare } = await pair(async (_, signal) => {
    active = signal
    if (kind === 'error') throw Error()
    return pending
  })
  start.approve(compare)
  join.approve(compare)
  await expect.poll(() => pc.at(-1)?.kind).toBe('ready')
  expect(start.send(jpeg(), async () => true)).toBe(true)
  await expect.poll(() => active !== undefined).toBe(true)
  if (kind === 'exit') {
    join.close()
    expect(active?.aborted).toBe(true)
  }
  resolve(kind === 'exit')
  for (const states of [pc, app]) {
    await expect.poll(() => states.at(-1)?.kind).toBe('ended')
    expect(states.some((s) => s.kind === 'ready' && s.received > 0)).toBe(false)
  }
})
it('refuses another origin before sending a browser credential', async () => {
  const ws = await open(env.EXTENSION_ORIGIN)
  const states: ChannelStatus[] = []
  browserChannel(
    ws,
    'https://other.invalid',
    { kind: 'browser', key: env.BROWSER_KEY },
    () => true,
    (s) => states.push(s),
  )
  expect(states).toEqual([{ kind: 'ended', uncertain: false }])
  expect(ws.readyState).not.toBe(1)
})
it('cancels a late tab check before sending', async () => {
  let release!: () => void
  let calls = 0
  const { start, join, pc, app, compare } = await pair(async () => {
    calls++
    return true
  })
  start.approve(compare)
  join.approve(compare)
  await expect.poll(() => pc.at(-1)?.kind).toBe('ready')
  start.send(
    jpeg(),
    () =>
      new Promise<boolean>((resolve) => {
        release = () => resolve(true)
      }),
  )
  await expect.poll(() => release).toBeDefined()
  start.close()
  release()
  await expect.poll(() => app.at(-1)?.kind).toBe('ended')
  expect(calls).toBe(0)
  expect(pc.at(-1)).toEqual({ kind: 'ended', uncertain: false })
})
it.each(['wrong receipt', 'send error'])('reports delivery uncertainty correctly on %s', async (kind) => {
  let deliver!: () => void
  const { socket, start, join, pc, compare } = await pair(
    () =>
      new Promise<boolean>((resolve) => {
        deliver = () => resolve(false)
      }),
  )
  start.approve(compare)
  join.approve(compare)
  await expect.poll(() => pc.at(-1)?.kind).toBe('ready')
  if (kind === 'send error')
    Object.defineProperty(socket, 'send', {
      value: () => {
        throw Error()
      },
    })
  expect(start.send(jpeg(), async () => true)).toBe(true)
  if (kind === 'wrong receipt') {
    await expect.poll(() => deliver).toBeDefined()
    socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'ack', id: 2 }) }))
    deliver()
  }
  await expect.poll(() => pc.at(-1)?.kind).toBe('ended')
  expect(pc.at(-1)).toEqual({ kind: 'ended', uncertain: kind === 'wrong receipt' })
})
it('drops stale close notifications after replacement', async () => {
  const ws = await open(env.EXTENSION_ORIGIN)
  const states: ChannelStatus[] = []
  let owns = true
  const client = browserChannel(
    ws,
    env.SERVICE_ORIGIN,
    { kind: 'browser', key: env.BROWSER_KEY },
    () => owns,
    (s) => states.push(s),
  )
  await expect.poll(() => states.at(-1)?.kind).toBe('offer')
  owns = false
  client.close()
  expect(ws.readyState).not.toBe(1)
  expect(states).toHaveLength(1)
})

it('exchanges and transfers only after a single invitation and independent comparisons', async () => {
  const send = vi.spyOn(BrowserRelay.prototype, 'sendInvitation').mockResolvedValue(undefined)
  const pc: ChannelStatus[] = [],
    app: ChannelStatus[] = []
  const start = browserChannel(
    await open(env.EXTENSION_ORIGIN),
    env.SERVICE_ORIGIN,
    { kind: 'browser', key: env.BROWSER_KEY, mail: true },
    () => true,
    (s) => pc.push(s),
  )
  await expect.poll(() => pc.at(-1)?.kind).toBe('mailOpen')
  const accept = vi.fn(async (_image: ArrayBuffer, _signal: AbortSignal) => true)
  const join = browserChannel(
    await open(env.APP_ORIGIN),
    env.SERVICE_ORIGIN,
    { kind: 'phone', code: null, accept },
    () => true,
    (s) => app.push(s),
  )
  for (const states of [pc, app]) await expect.poll(() => states.at(-1)?.kind).toBe('mailPair')
  expect(send).not.toHaveBeenCalled()
  join.invite()
  start.invite()
  start.invite()
  for (const states of [pc, app]) await expect.poll(() => states.at(-1)?.kind).toBe('mailSent')
  expect(send).toHaveBeenCalledOnce()
  expect(start.send(jpeg(), async () => true)).toBe(false)
  const response = await worker.fetch(
    new Request(env.SERVICE_ORIGIN + '/invite', {
      method: 'POST',
      headers: {
        Origin: env.SERVICE_ORIGIN,
        'Content-Type': 'application/octet-stream',
        'CF-Connecting-IP': '192.0.2.2',
      },
      body: send.mock.calls[0]![0],
    }),
    env,
  )
  expect(response.status).toBe(204)
  for (const states of [pc, app]) await expect.poll(() => states.at(-1)?.kind).toBe('verify')
  const state = pc.at(-1)
  if (state?.kind !== 'verify') throw Error()
  expect(app.at(-1)).toEqual(state)
  expect([...pc, ...app].some((s) => s.kind === 'offer')).toBe(false)
  join.approve(state.compare)
  expect(start.send(jpeg(), async () => true)).toBe(false)
  start.approve(state.compare)
  await expect.poll(() => pc.at(-1)?.kind).toBe('ready')
  expect(start.send(jpeg(), async () => true)).toBe(true)
  await expect.poll(() => pc.at(-1)).toEqual({ kind: 'ready', received: 1 })
  expect(accept).toHaveBeenCalledOnce()
  expect(accept.mock.calls[0]![0]).toEqual(jpeg())
})
