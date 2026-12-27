import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { agentEdit } from '../src/agent'
import { type AgentRecord, containsCredential, redact, SettingsSchema, withoutKeys } from '../src/config'
import { checkGateway, createDevice, gatewayMessages as msg } from '../src/gateway'
import { AGENT_ORIGINS } from '../src/providers'

const site = 'https://gateway.invalid:8642'
const original = AGENT_ORIGINS.openclaw
const token = 'synthetic-shared'
let row: AgentRecord
let socket: WebSocket
const send = vi.fn<(data: string) => void>(),
  close = vi.fn()
const factory = vi.fn((url: string) => {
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
it.each(['record', 'origin', 'provider', 'key', 'model'] as const)(
  'rejects a mismatched %s before opening',
  async (which) => {
    if (which === 'record') row.id = crypto.randomUUID()
    if (which === 'origin') row.device!.origin = 'https://other.invalid'
    if (which === 'provider') row.kind = 'hermes'
    if (which === 'key') row.endpoint.keyOrigin = 'https://other.invalid'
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
    expect(params.device.signature).toHaveLength(86)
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
