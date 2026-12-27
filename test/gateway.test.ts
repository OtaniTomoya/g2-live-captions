import { buildDeviceAuthPayloadV3 } from '@openclaw/gateway-client/browser'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { agentEdit } from '../src/agent'
import { type AgentRecord, containsCredential, redact, SettingsSchema, withoutKeys } from '../src/config'
import { checkGateway, createDevice, gatewayMessages as msg } from '../src/gateway'
import { AGENT_ORIGINS, networkWhitelist } from '../src/providers'

const site = 'https://gateway.invalid:8642'
const original = AGENT_ORIGINS.openclaw
const token = 'synthetic-shared'
let row: AgentRecord
let socket: WebSocket
const send = vi.fn<(data: string) => void>(),
  close = vi.fn()
const factory = vi.fn(function GatewaySocket(url: string) {
  socket = Object.assign(Object.create(WebSocketPrototype), { send, close })
  Object.defineProperties(socket, { url: { value: url, configurable: true }, readyState: { value: 1 } })
  return socket
})
const WebSocketPrototype = { onopen: null, onmessage: null, onclose: null, onerror: null }
beforeEach(async () => {
  vi.clearAllMocks()
  vi.stubGlobal('origin', 'https://app.invalid')
  vi.stubGlobal('WebSocket', factory)
  AGENT_ORIGINS.openclaw = new Set([site])
  row = {
    id: crypto.randomUUID(),
    label: '試験',
    kind: 'openclaw',
    model: 'main',
    endpoint: agentEdit(undefined, 'openclaw', site, token),
  }
  row.device = await createDevice(row)
})
afterEach(() => {
  vi.useRealTimers()
  AGENT_ORIGINS.openclaw = original
  vi.unstubAllGlobals()
})
function start(signal = new AbortController().signal, current = () => true) {
  const settings = SettingsSchema.parse({ agents: [row] })
  return checkGateway(settings, settings.agents[0]!, signal, current)
}
function receive(data: unknown) {
  socket.onmessage?.call(socket, { data: JSON.stringify(data) } as MessageEvent)
}
function challenge() {
  socket.onopen?.call(socket, new Event('open'))
  receive({ type: 'event', event: 'connect.challenge', payload: { nonce: 'fresh', ts: Date.now() } })
}
async function request() {
  challenge()
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
  return JSON.parse(send.mock.calls[0]![0])
}
it('keeps device secrets only in settings and detects them in outgoing text', () => {
  const s = SettingsSchema.parse({ agents: [row] })
  const d = row.device!.d
  expect(redact(d, s)).toBe('***')
  expect(containsCredential(d, s)).toBe(true)
  expect(JSON.stringify(withoutKeys(s))).not.toContain(d)
})
it.each(['record', 'origin', 'provider', 'key', 'model', 'device'] as const)(
  'rejects a mismatched %s before opening',
  async (which) => {
    if (which === 'record') row.id = crypto.randomUUID()
    if (which === 'origin') row.device!.origin = 'https://other.invalid'
    if (which === 'provider') row.kind = 'hermes'
    if (which === 'key') row.endpoint.keyOrigin = 'https://other.invalid'
    if (which === 'device') delete row.device
    if (which === 'model') row.model = ''
    expect(await start()).toBe(msg.invalid)
    expect(factory).not.toHaveBeenCalled()
  },
)
it.each(['ok', 'scope', 'features', 'auth', 'role', 'method'])(
  'checks the signed handshake and closes once for %s',
  async (which) => {
    const result = start()
    expect(factory).toHaveBeenCalledWith('wss://gateway.invalid:8642/')
    expect(send).not.toHaveBeenCalled()
    const { method, id, params } = await request()
    expect(method).toBe('connect')
    expect(params.auth).toEqual({ token })
    expect(params.device).toMatchObject({ id: row.device!.fingerprint, publicKey: row.device!.x, nonce: 'fresh' })
    const pub = await crypto.subtle.importKey(
      'jwk',
      { kty: 'OKP', crv: 'Ed25519', x: row.device!.x },
      'Ed25519',
      false,
      ['verify'],
    )
    const signed = buildDeviceAuthPayloadV3({
      deviceId: row.device!.fingerprint,
      clientId: params.client.id,
      clientMode: params.client.mode,
      role: 'operator',
      scopes: params.scopes,
      signedAtMs: params.device.signedAt,
      token,
      nonce: 'fresh',
      platform: 'web',
    })
    expect(
      await crypto.subtle.verify(
        'Ed25519',
        pub,
        Buffer.from(params.device.signature, 'base64url'),
        new TextEncoder().encode(signed),
      ),
    ).toBe(true)
    expect(params.scopes).toEqual(['operator.read', 'operator.write', 'operator.approvals'])
    expect(JSON.stringify(params)).not.toContain(row.device!.d)
    const payload = {
      type: 'hello-ok',
      protocol: 4,
      features: { methods: which === 'features' ? [] : ['approval.get', 'approval.resolve', 'chat.send'] },
      auth: {
        role: which === 'role' ? 'node' : 'operator',
        method: which === 'method' ? 'none' : 'token',
        scopes: which === 'scope' ? ['operator.read'] : params.scopes,
        deviceToken: 'synthetic-response',
      },
    }
    receive(
      which === 'auth'
        ? { type: 'res', id, ok: false, error: { code: 'NOT_PAIRED', message: token } }
        : { type: 'res', id, ok: true, payload },
    )
    expect(await result).toBe(which === 'auth' ? msg.pairing : which === 'ok' ? msg.ok : msg.scope)
    expect(close).toHaveBeenCalled()
    expect(send).toHaveBeenCalledOnce()
    expect(factory).toHaveBeenCalledOnce()
  },
)
it('does not send after cancellation while signing', async () => {
  const abort = new AbortController()
  const result = start(abort.signal)
  challenge()
  abort.abort()
  expect(await result).toBe(msg.cancelled)
  expect(close).toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
})
it('times out before opening without reconnecting', async () => {
  vi.useFakeTimers()
  const result = start()
  await vi.advanceTimersByTimeAsync(30000)
  expect(await result).toBe(msg.timeout)
  expect(factory).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalled()
})
it('does not sign for a replacement destination', async () => {
  const result = start()
  Object.defineProperty(socket, 'url', { value: 'wss://other.invalid/' })
  challenge()
  expect(await result).toBe(msg.failed)
  expect(send).not.toHaveBeenCalled()
})
it('rejects a changed fingerprint without sending a credential', async () => {
  row.device!.fingerprint = '0'.repeat(64)
  const result = start()
  challenge()
  expect(await result).toBe(msg.device)
  expect(send).not.toHaveBeenCalled()
})
it('includes the dedicated Gateway socket with the private HTTPS endpoint', () => {
  expect(networkWhitelist()).toEqual(expect.arrayContaining([site, 'wss://gateway.invalid:8642']))
})
it.each([-61000, 61000, null])('rejects stale, future or missing challenge timestamps (%s)', async (offset) => {
  const result = start()
  socket.onopen?.call(socket, new Event('open'))
  receive({
    type: 'event',
    event: 'connect.challenge',
    payload: { nonce: 'fresh', ts: offset === null ? null : Date.now() + offset },
  })
  expect(await result).toBe(msg.failed)
  expect(send).not.toHaveBeenCalled()
  expect(close).toHaveBeenCalled()
})
it.each([
  ['AUTH_SCOPE_MISMATCH', msg.scope],
  ['PAIRING_REQUIRED', msg.pairing],
  ['UNAVAILABLE', msg.failed],
])('classifies %s without exposing server text', async (code, answer) => {
  const result = start()
  const { id } = await request()
  receive({ type: 'res', id, ok: false, error: { code: 'INVALID_REQUEST', message: token, details: { code } } })
  expect(await result).toBe(answer)
  expect(close).toHaveBeenCalled()
})
it('cancels before sending when settings change during signing', async () => {
  let current = true
  const result = start(undefined, () => current)
  challenge()
  current = false
  await result
  expect(send).not.toHaveBeenCalled()
  expect(close).toHaveBeenCalled()
})
it.each(['disconnect', 'abort', 'suspended', 'changed', 'success', 'lostReceipt'])(
  '§125 closes outstanding review on %s',
  async (mode) => {
    const c = new AbortController()
    const s = SettingsSchema.parse({ agents: [row] })
    const display = vi.fn()
    let release!: () => void
    let active: AbortSignal | undefined
    const ask = vi.fn(
      (_text: string, _until: number, signal: AbortSignal) =>
        new Promise<'once'>((resolve) => {
          active = signal
          release = () => resolve('once')
        }),
    )
    const result = checkGateway(s, s.agents[0]!, c.signal, () => true, {
      text: '指示',
      review: { ask, safe: () => true },
      check: async () => {
        if (mode === 'changed') throw Error()
      },
      display,
    })
    const { id, params } = await request()
    receive({
      type: 'res',
      id,
      ok: true,
      payload: {
        type: 'hello-ok',
        protocol: 4,
        auth: { role: 'operator', method: 'token', scopes: params.scopes },
        features: { methods: ['approval.get', 'approval.resolve', 'chat.send'] },
      },
    })
    if (mode === 'changed') {
      expect(await result).toBeTruthy()
      expect(send).toHaveBeenCalledOnce()
      return
    }
    async function next(n: number) {
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(n))
      return JSON.parse(send.mock.calls[n - 1]![0])
    }
    const submitted = await next(2)
    expect(submitted.method).toBe('chat.send')
    const turn = { runId: submitted.params.idempotencyKey, sessionKey: submitted.params.sessionKey, agentId: 'main' }
    receive({ type: 'res', id: submitted.id, ok: true, payload: { runId: turn.runId, status: 'started' } })
    const stamp = { id: 'operation', createdAtMs: Date.now() - 5000, expiresAtMs: Date.now() + 45000 }
    receive({
      type: 'event',
      event: 'exec.approval.requested',
      payload: { ...stamp, approvalKind: 'exec', request: { ...turn, host: 'gateway', command: '資料を確認' } },
    })
    const approval = {
      ...stamp,
      status: 'pending',
      presentation: {
        agentId: 'main',
        kind: 'exec',
        host: 'gateway',
        commandText: '資料を確認',
        allowedDecisions: ['allow-once', 'deny'],
      },
    }
    const lookup = await next(3)
    expect(lookup.method).toBe('approval.get')
    receive({ type: 'res', id: lookup.id, ok: true, payload: { approval } })
    await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce())
    expect(ask.mock.calls[0]![0]).toContain('接続先 gateway・invalid:8642')
    if (mode === 'disconnect') socket.onclose?.call(socket, { code: 1006 } as CloseEvent)
    if (mode === 'abort') c.abort()
    if (mode === 'suspended') receive({ type: 'event', event: 'gateway.suspension', payload: { phase: 'draining' } })
    if (mode !== 'success' && mode !== 'lostReceipt') {
      expect(await result).toContain('不明')
      expect(active?.aborted).toBe(true)
      release()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(send).toHaveBeenCalledTimes(3)
      expect(display).not.toHaveBeenCalled()
      return
    }
    release()
    const second = await next(4)
    expect(second.method).toBe('approval.get')
    receive({ type: 'res', id: second.id, ok: true, payload: { approval } })
    const decide = await next(5)
    expect(decide.method).toBe('approval.resolve')
    expect(decide.params).toEqual({ id: stamp.id, kind: 'exec', decision: 'allow-once' })
    if (mode === 'lostReceipt') {
      socket.onclose?.call(socket, { code: 1006 } as CloseEvent)
      expect(await result).toContain('不明')
      expect(factory).toHaveBeenCalledOnce()
      expect(send).toHaveBeenCalledTimes(5)
      expect(display).not.toHaveBeenCalled()
      return
    }
    receive({
      type: 'res',
      id: decide.id,
      ok: true,
      payload: {
        applied: true,
        approval: { ...approval, status: 'allowed', decision: 'allow-once', resolvedAtMs: Date.now() },
      },
    })
    receive({
      type: 'event',
      event: 'chat',
      payload: { ...turn, state: 'final', message: { role: 'assistant', content: '完了' } },
    })
    expect(await result).toBe('')
    expect(display).toHaveBeenCalledWith('許可 1件　拒否 0件\n完了')
    expect(close).toHaveBeenCalled()
  },
)
