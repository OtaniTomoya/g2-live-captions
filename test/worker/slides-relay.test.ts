import { reset, runInDurableObject } from 'cloudflare:test'
import { env as bindings } from 'cloudflare:workers'
import { afterEach, expect, it } from 'vitest'
import { relayOutput } from '../../src/slide-protocol'
import { joinSlides, type SlideStatus } from '../../src/slide-session'
import worker, { type Env } from '../../worker/slides'

const env = bindings as { SLIDES: DurableObjectNamespace } & Env
const host = env.EXTENSION_ORIGIN
const phone = env.APP_ORIGIN
const sockets = new Set<WebSocket>()
function request(origin: string, headers: Record<string, string> = {}, suffix = '') {
  return worker.fetch(
    new Request(env.SERVICE_ORIGIN + '/slides' + suffix, {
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
    messages.push(JSON.parse(String(e.data)))
  })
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
  pc.send({ type: 'start', key: env.SLIDE_KEY })
  const offer = await pc.next()
  if (offer.type !== 'offer') throw Error()
  return { pc, code: offer.code }
}
async function pair(approve = true) {
  const { pc, code } = await start()
  const app = await connect(phone)
  app.send({ type: 'join', code })
  const verify = await app.next()
  expect(await pc.next()).toEqual(verify)
  if (verify.type !== 'verify') throw Error()
  if (approve) {
    pc.send({ type: 'approve', compare: verify.compare })
    expect(await pc.next()).toEqual({ type: 'ready' })
    expect(await app.next()).toEqual({ type: 'ready' })
  }
  return { pc, app }
}
const initial = { type: 'observe', page: 1, total: 4, revision: 1, ack: 0, notes: '紹介' }
const move = { type: 'move', page: 1, revision: 1, delta: 1 }

it('relays observations and correlated moves only between the confirmed peers', async () => {
  const { pc, app } = await pair()
  expect((await request(phone)).status).toBe(403)
  expect((await request(host)).status).toBe(403)
  pc.send(initial)
  expect(await app.next()).toEqual(initial)
  app.send(move)
  expect(await pc.next()).toEqual({ ...move, id: 1 })
  const observed = { ...initial, revision: 2, page: 2, ack: 1 }
  pc.send(observed)
  expect(await app.next()).toEqual(observed)
  app.send({ ...move, page: 2, revision: 2, delta: -1 })
  expect(await pc.next()).toEqual({ ...move, page: 2, revision: 2, delta: -1, id: 2 })
  app.ws.close(1000)
  await pc.ended
})
it('rejects a second move while an unsolicited position change crosses the first', async () => {
  const { pc, app } = await pair()
  pc.send(initial)
  await app.next()
  app.send(move)
  await pc.next()
  pc.send({ ...initial, revision: 2, page: 2 })
  await app.next()
  app.send({ ...move, revision: 2, page: 2 })
  await pc.ended
  expect(pc.messages).toEqual([])
})
it('never forwards a note before approval', async () => {
  const { pc, app } = await pair(false)
  pc.send(initial)
  await app.ended
  expect(app.messages).toEqual([])
})
it('refuses unrelated origins, other paths, ambient credentials and missing upgrades', async () => {
  for (const response of [
    await request(phone),
    await request(host + '/'),
    await request(host, { Cookie: 'x=y' }),
    await request(host, { Authorization: 'x' }),
    await request(host, { Upgrade: 'http' }),
    await request(host, {}, '?x'),
    await request(host, { 'Sec-WebSocket-Protocol': 'x' }),
  ]) {
    expect(response.status).toBe(403)
    expect(await response.text()).toBe('')
  }
})
it('requires a separate presenter key before creating an offer', async () => {
  const pc = await connect(host)
  pc.send({ type: 'start', key: 'g2sl_' + 'b'.repeat(43) })
  await pc.ended
  expect(pc.messages).toEqual([])
  expect((await request(phone)).status).toBe(403)
})
it('revokes the offer on five incorrect guesses across connections', async () => {
  const { pc, code } = await start()
  const wrong = code === '00000000' ? '00000001' : '00000000'
  for (let i = 0; i < 5; i++) {
    const app = await connect(phone)
    app.send({ type: 'join', code: wrong })
    await app.ended
    expect(app.messages).toEqual([])
  }
  await pc.ended
  expect((await request(phone)).status).toBe(403)
})
it('consumes the offer once even for simultaneous connections', async () => {
  const { pc, code } = await start()
  const app = await connect(phone)
  const other = await connect(phone)
  app.send({ type: 'join', code })
  expect(await app.next()).toMatchObject({ type: 'verify' })
  other.send({ type: 'join', code })
  await other.ended
  expect(other.messages).toEqual([])
  expect(await pc.next()).toMatchObject({ type: 'verify' })
})
it.each([
  { notes: 'g2br_' + 'a'.repeat(43) },
  { notes: 'g2sl_' + 'a'.repeat(43) },
  { notes: 'https://example.invalid' },
  { notes: '\u202E' },
  { notes: '話'.repeat(4097) },
  { page: 5 },
  { total: 0 },
  { revision: 2 },
  { ack: 1 },
  { extra: true },
])('discards unsafe and invalid observations %#', async (change) => {
  const { pc, app } = await pair()
  pc.send({ ...initial, ...change })
  await app.ended
  expect(app.messages).toEqual([])
})
it.each([{ page: 2 }, { revision: 2 }, { delta: -1 }, { delta: 2 }, { type: 'observe' }])(
  'cannot dispatch an invalid or stale move %#',
  async (change) => {
    const { pc, app } = await pair()
    pc.send(initial)
    await app.next()
    app.send({ ...move, ...change })
    await pc.ended
    expect(pc.messages).toEqual([])
  },
)
it.each(['offer', 'peer', 'session', 'pending'])(
  'enforces the %s deadline even before the next timer callback',
  async (kind) => {
    const { pc, app } = await pair(kind !== 'offer')
    if (kind === 'pending') {
      pc.send(initial)
      await app.next()
      app.send(move)
      await pc.next()
    }
    await runInDurableObject(env.SLIDES.getByName('owner'), (relay) => {
      const s = Reflect.get(relay, 'current') as { phone: { expires: number }; pendingUntil: number; end: number }
      if (kind === 'peer') s.phone.expires = Date.now()
      else if (kind === 'pending') s.pendingUntil = Date.now()
      else s.end = Date.now()
    })
    app.send({ type: 'ping' })
    await Promise.all([pc.ended, app.ended])
    expect(app.messages).toEqual([])
  },
)
it('closes even without incoming traffic when the initial frame is absent', async () => {
  const pc = await connect(host)
  await pc.ended
  expect(pc.messages).toEqual([])
}, 9000)
it('bounds heartbeat traffic and stops both peers', async () => {
  const { pc, app } = await pair()
  for (let i = 0; i < 15; i++) app.send({ type: 'ping' })
  await pc.ended
  expect(app.messages.length).toBeLessThanOrEqual(10)
})
it.each([
  'data:text/plain,hello',
  'file:/private/report',
  'mailto:hello@example.invalid',
  'javascript:alert(1)',
  'example.org/path',
  'facetime:+12025550123',
  'facetime-audio:person',
  'custom-app:/action',
  'tel:123',
  'example.js.com/path',
  '例え.テスト/資料',
  'example.invalid/path',
])('does not forward a URL in notes %#', async (notes) => {
  const { pc, app } = await pair()
  pc.send({ ...initial, notes })
  await expect.poll(() => app.messages.length || app.ws.readyState !== 1).toBeTruthy()
  expect(app.messages).toEqual([])
})
it.each([
  '資料は report.pdf を参照',
  'Node.js の概要',
  'AI：概要',
  '評価は3.5/5',
  'Windows：概要',
  'metadata:概要',
  '議題：1.開始',
])('keeps ordinary notes connected %#', async (notes) => {
  const { pc, app } = await pair()
  pc.send({ ...initial, notes })
  await expect.poll(() => app.messages.length || app.ws.readyState !== 1).toBeTruthy()
  expect(app.messages).toEqual([{ ...initial, notes }])
})

it('joins the phone client twice without replaying a pending move or earlier notes', async () => {
  for (const n of [1, 2]) {
    const { pc, code } = await start()
    const app = await connect(phone)
    const states: SlideStatus[] = []
    const client = joinSlides(
      app.ws,
      code,
      () => true,
      (state) => states.push(state),
    )
    const verify = await pc.next()
    if (verify.type !== 'verify') throw Error()
    await expect.poll(() => states[0]).toEqual({ kind: 'verify', compare: verify.compare })
    pc.send({ type: 'approve', compare: verify.compare })
    await pc.next()
    const content = { ...initial, notes: '発表' + n }
    pc.send(content)
    await expect.poll(() => states.at(-1)).toMatchObject({ kind: 'ready', view: { slide: content, busy: false } })
    client.move(-1, 1)
    client.move(1, 2)
    client.move(1, 1)
    client.move(1, 1)
    expect(await pc.next()).toEqual({ ...move, id: 1 })
    if (n === 2) {
      pc.send({ ...content, page: 3, revision: 2 })
      await expect.poll(() => states.at(-1)).toMatchObject({ view: { busy: true, slide: { page: 3 } } })
      client.move(-1, 2)
      pc.send({ ...content, page: 3, revision: 3, ack: 1 })
      await expect.poll(() => states.at(-1)).toMatchObject({ view: { busy: false } })
      client.move(-1, 3)
      expect(await pc.next()).toEqual({ ...move, id: 2, delta: -1, page: 3, revision: 3 })
      pc.send({ ...content, page: 2, revision: 4, ack: 2 })
      await expect.poll(() => states.at(-1)).toMatchObject({ view: { busy: false } })
    }
    pc.ws.close(1000)
    await app.ended
    expect(states.at(-1)).toEqual({ kind: 'ended', uncertain: n === 1 })
    client.close()
    expect(pc.messages).toEqual([])
  }
})

import { type PresenterStatus, presentSlides } from '../../src/presenter-session'

it('gates presenter reads behind comparison, acknowledges actual moves and closes both clients', async () => {
  const pc = await connect(host)
  let page = 1
  let reads = 0
  let clicks = 0
  const events: PresenterStatus[] = []
  const snapshot = () => ({ page, total: 3, notes: ['導入', '説明', '結論'][page - 1]! })
  const presenter = presentSlides(
    pc.ws,
    env.SLIDE_KEY,
    () => true,
    {
      read: async () => {
        reads++
        return snapshot()
      },
      move: async (expected, delta, signal, guard) => {
        signal.throwIfAborted()
        if (!guard.allowed() || Date.now() >= guard.expiresAt) throw Error()
        if (expected.page !== page) return { kind: 'skipped', slide: snapshot() }
        clicks++
        page += delta
        return { kind: 'sent' }
      },
    },
    (event) => events.push(event),
  )
  const offer = await pc.next()
  if (offer.type !== 'offer') throw Error()
  const app = await connect(phone)
  const received: SlideStatus[] = []
  const session = joinSlides(
    app.ws,
    offer.code,
    () => true,
    (s) => received.push(s),
  )
  const verify = await app.next()
  if (verify.type !== 'verify') throw Error()
  expect(await pc.next()).toEqual(verify)
  expect(reads).toBe(0)
  expect(received).toEqual([{ kind: 'verify', compare: verify.compare }])
  presenter.approve(verify.compare)
  expect(await app.next()).toEqual({ type: 'ready' })
  expect(await app.next()).toMatchObject({ ...snapshot(), revision: 1, ack: 0 })
  session.move(1, 1)
  expect(await app.next()).toMatchObject({ page: 2, notes: '説明', revision: 2, ack: 1 })
  expect(clicks).toBe(1)
  expect(received.at(-1)).toMatchObject({ kind: 'ready', view: { busy: false, slide: { page: 2 } } })
  session.close()
  await pc.ended
  expect(events.at(-1)).toMatchObject({ kind: 'ended', uncertain: false })
})
it('checks only a live pending command and never renews it', async () => {
  const { pc, app } = await pair()
  pc.send(initial)
  await app.next()
  app.send(move)
  await pc.next()
  pc.send({ type: 'check', id: 1 })
  const permit = await pc.next()
  if (permit.type !== 'permit') throw Error()
  expect(permit.remaining).toBeLessThanOrEqual(5000)
  expect(permit.id).toBe(1)
  pc.send({ ...initial, revision: 2, ack: 1, page: 2 })
  await app.next()
  pc.send({ type: 'check', id: 1 })
  await pc.ended
  await app.ended
})
it('closes both peers at the original deadline even after checking a pending move', async () => {
  const { pc, app } = await pair()
  pc.send(initial)
  await app.next()
  app.send(move)
  await pc.next()
  const stub = env.SLIDES.getByName('owner')
  const cutoff = await runInDurableObject(stub, (relay) => {
    const state = Reflect.get(relay, 'current') as { pendingUntil: number }
    state.pendingUntil = Date.now() + 1500
    return state.pendingUntil
  })
  pc.send({ type: 'check', id: 1 })
  const permit = await pc.next()
  if (permit.type !== 'permit') throw Error()
  expect(permit.remaining).toBeLessThanOrEqual(1500)
  const after = await runInDurableObject(stub, (relay) => Reflect.get(relay, 'current')?.pendingUntil)
  expect(after).toBe(cutoff)
  await Promise.all([pc.ended, app.ended])
  expect(app.messages).toEqual([])
}, 8000)
