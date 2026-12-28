import { reset, runInDurableObject } from 'cloudflare:test'
import { env as bindings } from 'cloudflare:workers'
import { afterEach, expect, it } from 'vitest'
import { relayOutput } from '../../src/browser-protocol'
import worker, { type Env } from '../../worker/browser'

const env = bindings as { BROWSER: DurableObjectNamespace } & Env
const host = env.EXTENSION_ORIGIN
const phone = env.APP_ORIGIN
const sockets = new Set<WebSocket>()
function request(origin: string, headers: Record<string, string> = {}, suffix = '') {
  return worker.fetch(
    new Request(env.SERVICE_ORIGIN + '/browser' + suffix, {
      headers: { Origin: origin, Upgrade: 'websocket', 'CF-Connecting-IP': '192.0.2.1', ...headers },
    }),
    env,
  )
}
async function connect(origin: string) {
  const response = await request(origin)
  expect(response.status).toBe(101)
  const ws = response.webSocket!
  sockets.add(ws)
  const ended = new Promise<void>((resolve) =>
    ws.addEventListener('close', () => {
      sockets.delete(ws)
      resolve()
    }),
  )
  const messages: unknown[] = []
  ws.addEventListener('message', (e) => {
    messages.push(typeof e.data === 'string' ? JSON.parse(e.data) : e.data)
  })
  ws.binaryType = 'arraybuffer'
  ws.accept()
  return {
    ended,
    ws,
    messages,
    send: (data: unknown) => ws.send(JSON.stringify(data)),
    async next() {
      await expect.poll(() => messages.length).toBeGreaterThan(0)
      return relayOutput.parse(messages.shift())
    },
  }
}
afterEach(async () => {
  for (const socket of sockets) socket.close(1000)
  sockets.clear()
  await reset()
})
async function start() {
  const pc = await connect(host)
  pc.send({ type: 'start', key: env.BROWSER_KEY })
  const offer = await pc.next()
  if (offer.type !== 'offer') throw Error()
  return { pc, code: offer.code }
}
const point = '04' + 'ab'.repeat(64)
function image(id = 1, length = 21) {
  const bytes = new ArrayBuffer(length)
  new DataView(bytes).setUint32(0, id)
  return bytes
}
async function paired() {
  const { pc, code } = await start()
  const app = await connect(phone)
  app.send({ type: 'join', code, publicKey: point })
  expect(await pc.next()).toEqual({ type: 'recipient', publicKey: point })
  pc.send({ type: 'enc', enc: point })
  expect(await app.next()).toEqual({ type: 'enc', enc: point })
  return { pc, app }
}
it.each([true, false])('requires both confirmations, browser first %s', async (first) => {
  const { pc, app } = await paired()
  const [a, b] = first ? [pc, app] : [app, pc]
  a.send({ type: 'approve' })
  a.send({ type: 'ping' })
  expect(await a.next()).toEqual({ type: 'pong' })
  b.send({ type: 'approve' })
  for (const side of [pc, app]) expect(await side.next()).toEqual({ type: 'ready' })
  for (const id of [1, 2]) {
    const frame = image(id, id === 1 ? 2097172 : 21)
    pc.ws.send(frame)
    await expect.poll(() => app.messages.length).toBe(1)
    expect(app.messages.shift()).toEqual(frame)
    app.send({ type: 'ack', id })
    expect(await pc.next()).toEqual({ type: 'ack', id })
  }
})
it('does not forward after only browser approval', async () => {
  const { pc, app } = await paired()
  pc.send({ type: 'approve' })
  pc.ws.send(image())
  await Promise.all([pc.ended, app.ended])
  expect(app.messages).toEqual([])
})
it.each(['early ack', 'duplicate', 'invalid size', 'oversize', 'out of order', 'wrong role', 'wrong ack', 'reject'])(
  'ends on %s',
  async (scenario) => {
    const { pc, app } = await paired()
    for (const side of [pc, app]) side.send({ type: 'approve' })
    for (const side of [pc, app]) expect(await side.next()).toEqual({ type: 'ready' })
    if (scenario === 'early ack') app.send({ type: 'ack', id: 1 })
    else if (scenario === 'wrong role') app.ws.send(image())
    else if (scenario === 'invalid size') pc.ws.send(image(1, 20))
    else if (scenario === 'oversize') pc.ws.send(image(1, 2097173))
    else if (scenario === 'out of order') pc.ws.send(image(2))
    else {
      pc.ws.send(image())
      await expect.poll(() => app.messages.length).toBe(1)
      app.messages.shift()
      if (scenario === 'duplicate') pc.ws.send(image(2))
      else if (scenario === 'reject') app.send({ type: 'reject', id: 1 })
      else app.send({ type: 'ack', id: 2 })
    }
    await Promise.all([pc.ended, app.ended])
    expect(app.messages).toEqual([])
    expect(pc.messages).toEqual([])
  },
)
it.each(['offer', 'phone', 'compare', 'session', 'pending'])(
  'checks %s expiry on input before timer delivery',
  async (kind) => {
    const { pc, app } = kind === 'offer' ? { ...(await start()), app: undefined } : await paired()
    if (app && (kind === 'session' || kind === 'pending')) {
      for (const side of [pc, app]) side.send({ type: 'approve' })
      for (const side of [pc, app]) expect(await side.next()).toEqual({ type: 'ready' })
      if (kind === 'pending') {
        pc.ws.send(image())
        await expect.poll(() => app.messages.length).toBe(1)
        app.messages.shift()
      }
    }
    await runInDurableObject(env.BROWSER.getByName('owner'), (relay) => {
      const s = Reflect.get(relay, 'current') as { phone: { expires: number }; pendingUntil: number; end: number }
      if (kind === 'phone') s.phone.expires = Date.now()
      else if (kind === 'pending') s.pendingUntil = Date.now()
      else s.end = Date.now()
    })
    if (kind === 'pending') app!.send({ type: 'ack', id: 1 })
    else pc.send({ type: 'ping' })
    await Promise.all([pc.ended, app?.ended])
    expect(pc.messages).toEqual([])
    expect(app?.messages ?? []).toEqual([])
  },
)
it.each(['Cookie', 'Authorization', 'Sec-WebSocket-Protocol'])('refuses %s', async (header) => {
  expect((await request(host, { [header]: 'example' })).status).toBe(403)
})
it('rejects unexpected origins, query strings, paths and unsolicited phone connections', async () => {
  for (const origin of ['null', host + 'a', phone + '.invalid', env.SERVICE_ORIGIN, phone])
    expect((await request(origin)).status).toBe(403)
  for (const suffix of ['?id=1', '/', '/other']) expect((await request(host, {}, suffix)).status).toBe(403)
})
it('closes a wrong owner key without issuing an offer', async () => {
  const pc = await connect(host)
  pc.send({ type: 'start', key: 'g2br_' + 'ijklmnop'.repeat(5) + 'abA' })
  await pc.ended
  expect(pc.messages).toEqual([])
  expect((await request(phone)).status).toBe(403)
})
it('consumes the code once and refuses duplicate roles', async () => {
  const { pc, code } = await start()
  const app = await connect(phone)
  const late = await connect(phone)
  app.send({ type: 'join', code, publicKey: point })
  expect(await pc.next()).toEqual({ type: 'recipient', publicKey: point })
  late.send({ type: 'join', code, publicKey: point })
  await late.ended
  for (const origin of [host, phone]) expect((await request(origin)).status).toBe(403)
  pc.send({ type: 'ping' })
  expect(await pc.next()).toEqual({ type: 'pong' })
})
it('retires the offer after five wrong codes', async () => {
  const { pc, code } = await start()
  for (let i = 0; i < 5; i++) {
    const app = await connect(phone)
    app.send({ type: 'join', code: code === 'AAAAAA' ? 'BBBBBB' : 'AAAAAA', publicKey: point })
    await app.ended
  }
  await pc.ended
  expect(pc.messages).toEqual([])
  expect((await request(phone)).status).toBe(403)
})
it.each(['malformed', 'extra', 'overlong', 'burst', 'duplicate approval', 'disconnect'])(
  'cleans up both sides on %s',
  async (kind) => {
    const { pc, app } = await paired()
    if (kind === 'malformed') pc.ws.send('{')
    if (kind === 'extra') pc.send({ type: 'approve', extra: 1 })
    if (kind === 'overlong') pc.ws.send(' '.repeat(512) + '{"type":"ping"}')
    if (kind === 'burst') for (let i = 0; i < 21; i++) pc.send({ type: 'ping' })
    if (kind === 'duplicate approval') for (let i = 0; i < 2; i++) pc.send({ type: 'approve' })
    if (kind === 'disconnect') pc.ws.close(1000)
    await Promise.all([pc.ended, app.ended])
    expect(app.messages).toEqual([])
    await start()
  },
)
it('isolates an invalid unauthenticated join from the paired session', async () => {
  const { pc, code } = await start()
  const invalid = await connect(phone)
  invalid.ws.send('{')
  await invalid.ended
  const app = await connect(phone)
  app.send({ type: 'join', code, publicKey: point })
  expect(await pc.next()).toEqual({ type: 'recipient', publicKey: point })
})
it('admits the authenticated owner even when a browser has not sent its first frame', async () => {
  const stalled = await connect(host)
  const { pc } = await start()
  await stalled.ended
  pc.send({ type: 'ping' })
  expect(await pc.next()).toEqual({ type: 'pong' })
})
it('bounds admissions across locations at the owner object', async () => {
  const stub = env.BROWSER.getByName('owner')
  for (let i = 0; i < 31; i++) {
    const response = await stub.fetch(env.SERVICE_ORIGIN + '/browser', {
      headers: { Upgrade: 'websocket', Origin: host },
    })
    expect(response.status).toBe(i < 30 ? 101 : 429)
    if (response.webSocket) {
      const ws = response.webSocket
      ws.accept()
      const end = new Promise<void>((resolve) => ws.addEventListener('close', () => resolve()))
      ws.send('{}')
      await end
    }
  }
})
