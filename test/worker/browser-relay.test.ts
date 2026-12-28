import { reset, runInDurableObject } from 'cloudflare:test'
import { env as bindings } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import { relayOutput } from '../../src/browser-protocol'
import worker, { BrowserRelay, type Env } from '../../worker/browser'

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
  vi.restoreAllMocks()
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
async function mailPair() {
  const pc = await connect(host)
  pc.send({ type: 'mailStart', key: env.BROWSER_KEY })
  expect(await pc.next()).toEqual({ type: 'mailOpen' })
  const app = await connect(phone)
  app.send({ type: 'mailJoin', publicKey: point })
  for (const peer of [pc, app]) expect(await peer.next()).toEqual({ type: 'mailPair' })
  return { pc, app }
}
function confirm(token: string, origin = env.SERVICE_ORIGIN) {
  return worker.fetch(
    new Request(env.SERVICE_ORIGIN + '/invite', {
      method: 'POST',
      headers: { Origin: origin, 'CF-Connecting-IP': '192.0.2.2', 'Content-Type': 'application/octet-stream' },
      body: token,
    }),
    env,
  )
}
it('keeps mail and six-character offers separate', async () => {
  const { pc, code } = await start()
  const other = await connect(phone)
  other.send({ type: 'mailJoin', publicKey: point })
  await other.ended
  const app = await connect(phone)
  app.send({ type: 'join', publicKey: point, code })
  expect(await pc.next()).toEqual({ type: 'recipient', publicKey: point })
})
it('rejects manual phone joins to an email offer', async () => {
  const pc = await connect(host)
  pc.send({ type: 'mailStart', key: env.BROWSER_KEY })
  expect(await pc.next()).toEqual({ type: 'mailOpen' })
  const other = await connect(phone)
  other.send({ type: 'join', code: 'ABCDEF', publicKey: point })
  await other.ended
  const app = await connect(phone)
  app.send({ type: 'mailJoin', publicKey: point })
  expect(await pc.next()).toEqual({ type: 'mailPair' })
})
it('requires PC consent, consumes the invitation once, and still needs both approvals', async () => {
  const send = vi.spyOn(BrowserRelay.prototype, 'sendInvitation').mockResolvedValue(undefined)
  const { pc, app } = await mailPair()
  expect(send).not.toHaveBeenCalled()
  pc.send({ type: 'invite' })
  for (const peer of [pc, app]) expect(await peer.next()).toEqual({ type: 'mailSent' })
  expect(send).toHaveBeenCalledOnce()
  const token = send.mock.calls[0]![0]
  expect((await confirm(token, 'https://unrelated.invalid')).status).toBe(403)
  expect((await confirm('x'.repeat(token.length))).status).toBe(403)
  const results = await Promise.all([confirm(token), confirm(token)])
  expect(results.map((r) => r.status).sort()).toEqual([204, 403])
  const approved = await pc.next()
  expect(approved.type).toBe('mailApproved')
  expect(await app.next()).toEqual(approved)
  expect(await pc.next()).toEqual({ type: 'recipient', publicKey: point })
  pc.send({ type: 'enc', enc: point })
  expect(await app.next()).toEqual({ type: 'enc', enc: point })
  pc.send({ type: 'approve' })
  pc.send({ type: 'ping' })
  expect(await pc.next()).toEqual({ type: 'pong' })
  expect(app.messages).toEqual([])
  app.send({ type: 'approve' })
  for (const peer of [pc, app]) expect(await peer.next()).toEqual({ type: 'ready' })
})
it.each(['phone', 'extra', 'premature'])('never dispatches for %s invitations', async (kind) => {
  const send = vi.spyOn(BrowserRelay.prototype, 'sendInvitation').mockResolvedValue(undefined)
  if (kind === 'premature') {
    const pc = await connect(host)
    pc.send({ type: 'mailStart', key: env.BROWSER_KEY })
    await pc.next()
    pc.send({ type: 'invite' })
    await pc.ended
  } else {
    const { pc, app } = await mailPair()
    if (kind === 'phone') app.send({ type: 'invite' })
    else pc.send({ type: 'invite', to: 'other@example.invalid' })
    await Promise.all([pc.ended, app.ended])
  }
  expect(send).not.toHaveBeenCalled()
})
it.each(['app', 'pc', 'delivery-error'])('invalidates a pending invitation on %s exit', async (reason) => {
  let release = () => {}
  const delivery = new Promise<void>((resolve, reject) => {
    release = () => (reason === 'delivery-error' ? reject(Error('synthetic')) : resolve())
  })
  const send = vi.spyOn(BrowserRelay.prototype, 'sendInvitation').mockReturnValue(delivery)
  const { pc, app } = await mailPair()
  pc.send({ type: 'invite' })
  await expect.poll(() => send.mock.calls.length).toBe(1)
  const token = send.mock.calls[0]![0]
  expect((await confirm(token)).status).toBe(403)
  if (reason === 'delivery-error') release()
  else (reason === 'app' ? app : pc).ws.close(1000)
  await Promise.all([pc.ended, app.ended])
  const next = await start()
  if (reason !== 'delivery-error') release()
  expect((await confirm(token)).status).toBe(403)
  next.pc.send({ type: 'ping' })
  expect(await next.pc.next()).toEqual({ type: 'pong' })
  expect(send).toHaveBeenCalledOnce()
})
it('charges a failed mail attempt before dispatch and rejects immediate retries', async () => {
  const send = vi.spyOn(BrowserRelay.prototype, 'sendInvitation').mockRejectedValue(Error('synthetic'))
  for (let n = 0; n < 2; n++) {
    const { pc, app } = await mailPair()
    pc.send({ type: 'invite' })
    await Promise.all([pc.ended, app.ended])
  }
  expect(send).toHaveBeenCalledOnce()
})
it('bounds mail across the rolling day, even after a new pairing', async () => {
  const send = vi.spyOn(BrowserRelay.prototype, 'sendInvitation').mockResolvedValue(undefined)
  const { pc, app } = await mailPair()
  await runInDurableObject(env.BROWSER.getByName('owner'), (_, state) => {
    for (let i = 1; i <= 10; i++)
      state.storage.sql.exec('INSERT INTO invitations(issued) VALUES(?)', Date.now() - i * 120000)
  })
  pc.send({ type: 'invite' })
  await Promise.all([pc.ended, app.ended])
  expect(send).not.toHaveBeenCalled()
})
it('does not redeem an expired mail invitation even before timer cleanup', async () => {
  const send = vi.spyOn(BrowserRelay.prototype, 'sendInvitation').mockResolvedValue(undefined)
  const { pc, app } = await mailPair()
  pc.send({ type: 'invite' })
  expect(await pc.next()).toEqual({ type: 'mailSent' })
  expect(await app.next()).toEqual({ type: 'mailSent' })
  await runInDurableObject(env.BROWSER.getByName('owner'), (relay) => {
    const session = Reflect.get(relay, 'current') as { end: number }
    session.end = Date.now() - 1
  })
  expect((await confirm(send.mock.calls[0]![0])).status).toBe(403)
  await Promise.all([pc.ended, app.ended])
})

async function audioPeers(approve = true) {
  const pc = await connect(host)
  pc.send({ type: 'start', key: env.BROWSER_KEY, media: 'audio' })
  const offer = await pc.next()
  if (offer.type !== 'offer') throw Error()
  const app = await connect(phone)
  app.send({ type: 'join', code: offer.code, publicKey: point, media: 'audio' })
  expect(await pc.next()).toEqual({ type: 'recipient', publicKey: point })
  pc.send({ type: 'enc', enc: point })
  expect(await app.next()).toEqual({ type: 'enc', enc: point })
  if (!approve) return { pc, app }
  pc.send({ type: 'approve' })
  app.send({ type: 'approve' })
  for (const side of [pc, app]) expect(await side.next()).toEqual({ type: 'ready' })
  return { pc, app }
}
it('allows a second of sequential audio in flight and releases slots in order', async () => {
  const { pc, app } = await audioPeers()
  for (let i = 1; i <= 25; i++) pc.ws.send(image(i, 1304))
  await expect.poll(() => app.messages.length).toBe(25)
  for (let i = 1; i <= 25; i++) {
    expect(app.messages.shift()).toEqual(image(i, 1304))
    app.send({ type: 'ack', id: i })
  }
  await expect.poll(() => pc.messages.length).toBe(25)
  expect(pc.messages.at(-1)).toEqual({ type: 'ack', id: 25 })
  pc.ws.send(image(26, 1304))
  await expect.poll(() => app.messages.length).toBe(1)
})
it.each(['size', 'overflow', 'direction', 'sequence', 'ack', 'early', 'expired'])('ends audio on %s', async (kind) => {
  const { pc, app } = await audioPeers()
  if (kind === 'early') app.send({ type: 'ack', id: 1 })
  else if (kind === 'size') pc.ws.send(image(1, 1305))
  else if (kind === 'overflow') for (let id = 1; id <= 26; id++) pc.ws.send(image(id, 1304))
  else if (kind === 'direction') app.ws.send(image(1, 1304))
  else if (kind === 'sequence') pc.ws.send(image(2, 1304))
  else {
    pc.ws.send(image(1, 1304))
    pc.ws.send(image(2, 1304))
    await expect.poll(() => app.messages.length).toBe(2)
    if (kind === 'expired')
      await runInDurableObject(env.BROWSER.getByName('owner'), (relay) => {
        Reflect.set(Reflect.get(relay, 'current'), 'pendingUntil', Date.now())
      })
    app.send({ type: 'ack', id: kind === 'expired' ? 1 : 2 })
  }
  await Promise.all([pc.ended, app.ended])
})

it.each([true, false])('rejects cross-purpose joins before disclosing keys, email %s', async (mail) => {
  const pc = await connect(host)
  pc.send({ type: mail ? 'mailStart' : 'start', key: env.BROWSER_KEY, media: 'audio' })
  const offer = await pc.next()
  const app = await connect(phone)
  app.send(
    offer.type === 'offer'
      ? { type: 'join', code: offer.code, publicKey: point }
      : { type: 'mailJoin', publicKey: point },
  )
  await app.ended
  expect(pc.messages).toEqual([])
})
it('accepts a matched audio email pair only after confirmation', async () => {
  const send = vi.spyOn(BrowserRelay.prototype, 'sendInvitation').mockResolvedValue(undefined)
  const pc = await connect(host)
  pc.send({ type: 'mailStart', key: env.BROWSER_KEY, media: 'audio' })
  expect(await pc.next()).toEqual({ type: 'mailOpen' })
  const app = await connect(phone)
  app.send({ type: 'mailJoin', publicKey: point, media: 'audio' })
  for (const side of [pc, app]) expect(await side.next()).toEqual({ type: 'mailPair' })
  pc.send({ type: 'invite' })
  for (const side of [pc, app]) expect(await side.next()).toEqual({ type: 'mailSent' })
  expect((await confirm(send.mock.calls[0]![0])).status).toBe(204)
  expect((await pc.next()).type).toBe('mailApproved')
  expect(await pc.next()).toEqual({ type: 'recipient', publicKey: point })
})
it('keeps each original deadline when earlier audio is acknowledged', async () => {
  const { pc, app } = await audioPeers()
  for (let id = 1; id <= 3; id++) pc.ws.send(image(id, 1304))
  await expect.poll(() => app.messages.length).toBe(3)
  const relay = env.BROWSER.getByName('owner')
  const deadline = await runInDurableObject(relay, (instance) => {
    const s = Reflect.get(instance, 'current') as { audioDeadlines: number[]; pendingUntil: number }
    const limit = Date.now() + 1500
    s.audioDeadlines = [limit - 100, limit, limit + 100]
    s.pendingUntil = limit - 100
    return limit
  })
  app.send({ type: 'ack', id: 1 })
  expect(await pc.next()).toEqual({ type: 'ack', id: 1 })
  pc.ws.send(image(4, 1304))
  await expect.poll(() => app.messages.length).toBe(4)
  expect(await runInDurableObject(relay, (instance) => Reflect.get(instance, 'current').pendingUntil)).toBe(deadline)
})
it('never converts an image offer to tab audio', async () => {
  const { pc, code } = await start()
  const app = await connect(phone)
  app.send({ type: 'join', code, media: 'audio', publicKey: point })
  await app.ended
  expect(pc.messages).toEqual([])
})
it('does not forward audio after only one approval', async () => {
  const { pc, app } = await audioPeers(false)
  pc.send({ type: 'approve' })
  pc.ws.send(image(1, 1304))
  await Promise.all([pc.ended, app.ended])
  expect(app.messages).toEqual([])
})
it.each(['pc', 'app'] as const)('starts a fresh audio rate window for %s on mutual approval', async (side) => {
  const peers = await audioPeers()
  const peer = peers[side]
  const counts = await runInDurableObject(env.BROWSER.getByName('owner'), (instance) => {
    const s = Reflect.get(instance, 'current')
    return [s.host.count, s.phone.count]
  })
  expect(counts).toEqual([0, 0])
  for (let n = 0; n < 60; n++) peer.send({ type: 'ping' })
  peer.send({ type: 'ping' })
  await Promise.all([peers.pc.ended, peers.app.ended])
  expect(peer.messages).toEqual(Array.from({ length: 60 }, () => ({ type: 'pong' })))
})
