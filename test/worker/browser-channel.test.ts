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

it.each([true, false])('requires a single invitation and independent comparisons, audio %s', async (audio) => {
  const send = vi.spyOn(BrowserRelay.prototype, 'sendInvitation').mockResolvedValue(undefined)
  const pc: ChannelStatus[] = [],
    app: ChannelStatus[] = []
  const start = browserChannel(
    await open(env.EXTENSION_ORIGIN),
    env.SERVICE_ORIGIN,
    { kind: 'browser', key: env.BROWSER_KEY, mail: true, ...(audio ? { media: 'audio' as const } : {}) },
    () => true,
    (s) => pc.push(s),
  )
  await expect.poll(() => pc.at(-1)?.kind).toBe('mailOpen')
  const accept = vi.fn(async (_image: ArrayBuffer, _signal: AbortSignal) => true)
  const sink = vi.fn(async (_pcm: ArrayBuffer) => true)
  const join = browserChannel(
    await open(env.APP_ORIGIN),
    env.SERVICE_ORIGIN,
    audio ? { kind: 'phone', code: null, media: 'audio', audio: sink } : { kind: 'phone', code: null, accept },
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
  if (audio) {
    expect(start.send(jpeg(), async () => true)).toBe(false)
    const pcm = new ArrayBuffer(1280)
    expect(start.audio(pcm, 0, async () => true)).toBe(true)
    await expect.poll(() => sink.mock.calls.length).toBe(1)
    expect(sink.mock.calls[0]![0]).toEqual(pcm)
    expect(accept).not.toHaveBeenCalled()
    return
  }
  expect(start.audio(new ArrayBuffer(1280), 0, async () => true)).toBe(false)
  expect(start.send(jpeg(), async () => true)).toBe(true)
  await expect.poll(() => pc.at(-1)).toEqual({ kind: 'ready', received: 1 })
  expect(accept).toHaveBeenCalledOnce()
  expect(accept.mock.calls[0]![0]).toEqual(jpeg())
})

async function audioPair(audio: import('../../src/browser-audio').AudioSink) {
  const pc: ChannelStatus[] = [],
    app: ChannelStatus[] = []
  const socket = await open(env.EXTENSION_ORIGIN)
  const start = browserChannel(
    socket,
    env.SERVICE_ORIGIN,
    { kind: 'browser', key: env.BROWSER_KEY, media: 'audio' },
    () => true,
    (s) => pc.push(s),
  )
  await expect.poll(() => pc.at(-1)?.kind).toBe('offer')
  const offer = pc.at(-1)
  if (offer?.kind !== 'offer') throw Error()
  const join = browserChannel(
    await open(env.APP_ORIGIN),
    env.SERVICE_ORIGIN,
    { kind: 'phone', code: offer.code, media: 'audio', audio },
    () => true,
    (s) => app.push(s),
  )
  await expect.poll(() => app.at(-1)?.kind).toBe('verify')
  const verify = app.at(-1)
  if (verify?.kind !== 'verify') throw Error()
  expect(pc.at(-1)).toEqual(verify)
  expect(start.audio(new ArrayBuffer(1280), 0, async () => true)).toBe(false)
  join.approve(verify.compare)
  start.approve(verify.compare)
  for (const side of [pc, app]) await expect.poll(() => side.at(-1)?.kind).toBe('ready')
  expect(start.send(jpeg(), async () => true)).toBe(false)
  return { pc, app, start, join, socket }
}
it('keeps a single recent unsealed buffer and reports skipped samples', async () => {
  const sink = vi.fn(async (_pcm: ArrayBuffer, _offset: number, _gap: number) => true)
  const { start, pc, app } = await audioPair(sink)
  const block = new Uint8Array(1280)
  for (let i = 0; i < 10; i++) {
    block[0] = i
    expect(start.audio(block.buffer, i * 640, async () => true)).toBe(true)
  }
  block.fill(0)
  await expect.poll(() => sink.mock.calls.length).toBe(2)
  expect(sink.mock.calls.map(([pcm, offset, gap]) => [new Uint8Array(pcm)[0], offset, gap])).toEqual([
    [0, 0, 0],
    [9, 5760, 5120],
  ])
  expect(pc.filter((s) => s.kind === 'ready')).toHaveLength(1)
  expect(app.filter((s) => s.kind === 'ready')).toHaveLength(1)
})
it('ends audio on refused handoff without confirming delivery', async () => {
  const { pc, start } = await audioPair(async () => false)
  start.audio(new ArrayBuffer(1280), 0, async () => true)
  await expect.poll(() => pc.at(-1)).toEqual({ kind: 'ended', uncertain: true })
})
it('aborts the audio sink and never hands off queued audio after closing', async () => {
  let finish: ((ok: boolean) => void) | undefined
  const sink = vi.fn(
    async (_pcm: ArrayBuffer, _offset: number, _gap: number, _signal: AbortSignal) =>
      new Promise<boolean>((resolve) => {
        finish = resolve
      }),
  )
  const { start, join, pc } = await audioPair(sink)
  start.audio(new ArrayBuffer(1280), 0, async () => true)
  start.audio(new ArrayBuffer(1280), 640, async () => true)
  await expect.poll(() => sink.mock.calls.length).toBe(1)
  join.close()
  expect(sink.mock.calls[0]![3].aborted).toBe(true)
  finish?.(true)
  await expect.poll(() => pc.at(-1)?.kind).toBe('ended')
  expect(sink).toHaveBeenCalledOnce()
})
it('stops on duplicate or regressing capture positions', async () => {
  const { start, pc } = await audioPair(async () => true)
  expect(start.audio(new ArrayBuffer(1280), 640, async () => true)).toBe(true)
  expect(start.audio(new ArrayBuffer(1280), 640, async () => true)).toBe(false)
  expect(pc.at(-1)?.kind).toBe('ended')
})
it('skips stale unsent audio on a full socket without advancing HPKE', async () => {
  const sink = vi.fn(async (_pcm: ArrayBuffer, _offset: number, _gap: number) => true)
  const { start, socket } = await audioPair(sink)
  let bytes = 100000
  Object.defineProperty(socket, 'bufferedAmount', { get: () => bytes })
  for (let i = 0; i < 20; i++) start.audio(new ArrayBuffer(1280), i * 640, async () => true)
  bytes = 0
  start.audio(new ArrayBuffer(1280), 20 * 640, async () => true)
  await expect.poll(() => sink.mock.calls.length).toBe(1)
  expect(sink.mock.calls[0]!.slice(1, 3)).toEqual([12800, 12800])
})
it('releases only the newest waiting audio when the 25 frame window reopens', async () => {
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const offsets: number[] = []
  const { socket, start } = await audioPair(async (_pcm, offset) => {
    offsets.push(offset)
    await blocked
    return true
  })
  const sent = socket.send.bind(socket)
  let notify = () => {}
  let count = 0
  Object.defineProperty(socket, 'send', {
    value: (data: string | ArrayBuffer) => {
      sent(data)
      if (typeof data !== 'string') {
        count++
        notify()
      }
    },
  })
  for (let i = 0; i < 25; i++) {
    const posted = new Promise<void>((resolve) => {
      notify = resolve
    })
    expect(start.audio(new ArrayBuffer(1280), 640 * i, async () => true)).toBe(true)
    await posted
  }
  for (let i = 25; i < 32; i++) expect(start.audio(new ArrayBuffer(1280), 640 * i, async () => true)).toBe(true)
  await expect.poll(() => offsets.length).toBe(1)
  expect(count).toBe(25)
  release()
  await expect.poll(() => offsets.length).toBe(26)
  expect(offsets).toEqual([...Array.from({ length: 25 }, (_, i) => 640 * i), 640 * 31])
})
it.each(['expiry', 'wrong', 'late'])('closes on audio receipt %s', async (kind) => {
  let release!: () => void
  const blocked = new Promise<boolean>((resolve) => {
    release = () => resolve(true)
  })
  const sink = vi.fn(() => blocked)
  const { socket, start, pc } = await audioPair(sink)
  start.audio(new ArrayBuffer(1280), 0, async () => true)
  await expect.poll(() => sink.mock.calls.length).toBe(1)
  if (kind === 'wrong')
    socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'ack', id: 2 }) }))
  else {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2100)
    if (kind === 'expiry') expect(start.audio(new ArrayBuffer(1280), 640, async () => true)).toBe(false)
    else release()
  }
  await expect.poll(() => pc.at(-1)).toEqual({ kind: 'ended', uncertain: true })
  release()
})
it('rechecks the tab after sealing and refuses a changed target', async () => {
  const sink = vi.fn(async () => true)
  const { start, pc } = await audioPair(sink)
  const allowed = vi.fn(async () => false)
  expect(start.audio(new ArrayBuffer(1280), 0, allowed)).toBe(true)
  await expect.poll(() => pc.at(-1)?.kind).toBe('ended')
  expect(allowed).toHaveBeenCalledOnce()
  expect(sink).not.toHaveBeenCalled()
})
it('sends a final waiting block after the socket drains without further input', async () => {
  const sink = vi.fn(async () => true)
  const { start, socket } = await audioPair(sink)
  let bytes = 100000
  Object.defineProperty(socket, 'bufferedAmount', { get: () => bytes })
  expect(start.audio(new ArrayBuffer(1280), 0, async () => true)).toBe(true)
  bytes = 0
  await expect.poll(() => sink.mock.calls.length).toBe(1)
})

it.each(['before', 'revoked', 'peer', 'phone', 'failure'])(
  'closes paired tab speech exactly once on %s',
  async (reason) => {
    const { joinTab } = await import('../../src/stt/tab-link')
    const pc: ChannelStatus[] = [],
      app: ChannelStatus[] = []
    const socket = await open(env.EXTENSION_ORIGIN)
    const start = browserChannel(
      socket,
      env.SERVICE_ORIGIN,
      { kind: 'browser', key: env.BROWSER_KEY, media: 'audio' },
      () => true,
      (s) => pc.push(s),
    )
    await expect.poll(() => pc.at(-1)?.kind).toBe('offer')
    const offer = pc.at(-1)
    if (offer?.kind !== 'offer') throw Error()

    let active = true
    const ended = vi.fn(),
      event = vi.fn()
    let emit!: (e: import('../../src/stt/types').SttEvent) => void
    const engine = {
      start: vi.fn(async () => {}),
      push: vi.fn(),
      stop: vi.fn(async () => {}),
      restart: vi.fn(async () => {}),
      droppedFrames: 0,
    }
    const join = joinTab(await open(env.APP_ORIGIN), env.SERVICE_ORIGIN, offer.code, {
      update: (state) => app.push(state),
      ended,
      event,
      gap: vi.fn(),
      loss: vi.fn(),
      epochs: () => (active ? { translation: 0, search: 0 } : undefined),
      create: (cb) => {
        emit = cb
        return engine
      },
    })
    await expect.poll(() => app.at(-1)?.kind).toBe('verify')
    const verify = app.at(-1)
    if (verify?.kind !== 'verify') throw Error()
    if (reason === 'revoked') active = false
    if (reason === 'before' || reason === 'revoked') {
      start.close()
      await expect.poll(() => ended.mock.calls.length).toBe(1)
      expect(ended).toHaveBeenCalledWith(false)
      expect(engine.start).not.toHaveBeenCalled()
      return
    }
    join.approve(verify.compare)
    start.approve(verify.compare)
    await expect.poll(() => pc.at(-1)?.kind).toBe('ready')
    expect(engine.start).not.toHaveBeenCalled()
    expect(start.audio(new ArrayBuffer(1280), 0, async () => true)).toBe(true)
    await expect.poll(() => engine.push.mock.calls.length).toBe(1)
    if (reason === 'phone') join.stop()
    else if (reason === 'peer') start.close()
    else emit({ type: 'status', status: { kind: 'error', reason: '音声認識を開始できません' } })
    await expect.poll(() => pc.at(-1)?.kind).toBe('ended')
    await expect.poll(() => ended.mock.calls.length).toBe(1)
    join.stop()
    expect(ended).toHaveBeenCalledWith(true)
    expect(engine.stop).toHaveBeenCalledOnce()
    event.mockClear()
    emit({ type: 'utteranceEnd', at: 0 })
    expect(event).not.toHaveBeenCalled()
  },
)
