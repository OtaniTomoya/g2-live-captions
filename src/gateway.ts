import {
  GATEWAY_CLIENT_CAPS,
  GatewayBrowserDeviceAuthLifecycle,
  type GatewayBrowserDeviceAuthPlan,
  GatewayProtocolClient,
  PROTOCOL_VERSION,
  readConnectErrorDetailCode,
} from '@openclaw/gateway-client/browser'
import { agentIssue } from './agent'
import { type AgentRecord, containsCredential, credentialFor, type Settings } from './config'
import { executeTurn } from './openclaw-approval'
import type { RunReview } from './runs'

const client = {
  id: 'gateway-client',
  mode: 'ui',
  platform: 'web',
  version: '0.3.0',
  displayName: 'G2 Live Captions',
} as const
const scopes = ['operator.read', 'operator.write', 'operator.approvals']
const methods = ['chat.send', 'approval.get', 'approval.resolve']
const role = 'operator'
const encode = (bytes: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
async function fingerprint(publicKey: CryptoKey) {
  const bytes = await crypto.subtle.exportKey('raw', publicKey)
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (v) =>
    v.toString(16).padStart(2, '0'),
  ).join('')
}
export async function createDevice(row: AgentRecord) {
  const pair = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
  const { x, d } = await crypto.subtle.exportKey('jwk', pair.privateKey)
  if (!x || !d) throw new Error()
  return {
    x,
    d,
    record: row.id,
    origin: new URL(row.endpoint.baseUrl).origin,
    fingerprint: await fingerprint(pair.publicKey),
  }
}
async function identity(device: NonNullable<AgentRecord['device']>) {
  const jwk = { kty: 'OKP', crv: 'Ed25519', x: device.x }
  const pub = await crypto.subtle.importKey('jwk', jwk, 'Ed25519', true, ['verify'])
  const key = await crypto.subtle.importKey('jwk', { ...jwk, d: device.d }, 'Ed25519', false, ['sign'])
  if ((await fingerprint(pub)) !== device.fingerprint) throw new Error()
  return {
    deviceId: device.fingerprint,
    publicKey: device.x,
    sign: async (payload: string) => {
      const data = new TextEncoder().encode(payload)
      const signature = await crypto.subtle.sign('Ed25519', key, data)
      if (!(await crypto.subtle.verify('Ed25519', pub, signature, data))) throw new Error()
      return encode(signature)
    },
  }
}
export const gatewayMessages = {
  invalid: 'OpenClaw の接続先、エージェントID、機器登録を確認してください。',
  device: 'この端末では機器の鍵を利用できません。端末の対応と設定を確認してください。',
  failed: '機器を接続できませんでした。接続先と通信状態を確認してください。',
  pairing: '接続先で機器IDと登録の許可、キーを確認してから、もう一度お試しください。',
  scope: '接続先の読み書きと操作承認の権限、対応機能を確認してください。',
  ok: '機器の接続と操作承認の権限を確認しました。指示は送っていません。',
  timeout: '機器の接続確認が時間内に終わりませんでした。',
  cancelled: '機器の接続確認を中止しました。',
}

export function checkGateway(
  settings: Settings,
  row: AgentRecord,
  signal: AbortSignal,
  current: () => boolean,
  command?: { text: string; review: RunReview; check: () => Promise<void>; display: (text: string) => void },
): Promise<string> {
  const { device, endpoint } = row
  const token = credentialFor(endpoint)
  if (
    !settings.agents.includes(row) ||
    settings.privateMode ||
    !row.model ||
    row.kind !== 'openclaw' ||
    agentIssue(row, settings) ||
    !token ||
    !device ||
    device.record !== row.id ||
    device.origin !== new URL(endpoint.baseUrl).origin
  )
    return Promise.resolve(gatewayMessages.invalid)
  const url = 'wss://' + new URL(endpoint.baseUrl).host + '/'
  const auth = new GatewayBrowserDeviceAuthLifecycle({
    loadIdentity: () => identity(device),
    tokenStore: { load: () => null, store: () => {}, clear: () => {} },
  })
  return new Promise((resolve) => {
    const connection = new AbortController()
    let done = false,
      submitted = false,
      offset = 0
    const uncertain = '実行結果は不明です。接続先で確認してください。'
    const valid = () => !done && !signal.aborted && current()
    const end = (message: string) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      connection.abort()
      sdk.stop()
      resolve(message)
    }
    const cancel = () => end(submitted ? uncertain : gatewayMessages.cancelled)
    const fail = () => end(submitted ? uncertain : gatewayMessages.failed)
    const timer = setTimeout(() => end(gatewayMessages.timeout), 10000)
    const sdk = new GatewayProtocolClient<GatewayBrowserDeviceAuthPlan>({
      createRequestId: () => crypto.randomUUID(),
      handshake: { mode: 'require-challenge', timeoutMs: 9000 },
      reconnect: { initialMs: 1000, multiplier: 2, maxMs: 5000 },
      createSocket: (handlers) => {
        const ws = new WebSocket(url)
        ws.onopen = () => (valid() && ws.url === url ? handlers.open() : fail())
        ws.onmessage = ({ data }) =>
          valid() && typeof data === 'string' && data.length <= 524288 ? handlers.message(data) : fail()
        ws.onerror = fail
        ws.onclose = (e) => handlers.close(e.code, '')
        return {
          isOpen: () => ws.readyState === 1,
          send: (data) => {
            if (!valid() || ws.url !== url) throw new Error()
            ws.send(data)
          },
          close: () => ws.close(),
        }
      },
      buildConnectPlan: async ({ nonce, challengeTs, assertCurrent }) => {
        if (!valid() || !nonce || nonce.length > 512 || nonce.includes('|')) throw new Error()
        if (challengeTs == null || Math.abs(Date.now() - challengeTs) > 60000) {
          end(gatewayMessages.failed)
          throw new Error()
        }
        offset = challengeTs - performance.now()
        const plan = await auth.buildPlan({
          client,
          role,
          defaultScopes: scopes,
          token,
          nonce,
          ...(challengeTs !== undefined && { challengeTs }),
        })
        assertCurrent()
        if (!valid() || !plan.device) throw new Error()
        return plan
      },
      buildConnectParams: (plan) => ({
        minProtocol: PROTOCOL_VERSION,
        maxProtocol: PROTOCOL_VERSION,
        client,
        role,
        scopes,
        caps: [GATEWAY_CLIENT_CAPS.APPROVALS],
        device: plan.device,
        auth: plan.auth,
      }),
      onConnectPlanError: () => {
        end(gatewayMessages.device)
        return { closeCode: 4000, closeReason: '', stop: true }
      },
      onConnectFailure: (error) => {
        const code = readConnectErrorDetailCode(error.details) ?? error.gatewayCode
        end(
          code === 'AUTH_SCOPE_MISMATCH' || code === 'FORBIDDEN'
            ? gatewayMessages.scope
            : code === 'NOT_PAIRED' || code.startsWith('PAIRING_') || code.startsWith('AUTH_TOKEN_')
              ? gatewayMessages.pairing
              : gatewayMessages.failed,
        )
        return { closeCode: 4000, closeReason: '', stop: true }
      },
      onHello: (hello) => {
        const granted = hello.auth?.scopes,
          available = hello.features?.methods
        const ready =
          valid() &&
          hello.type === 'hello-ok' &&
          hello.protocol === PROTOCOL_VERSION &&
          hello.auth?.role === role &&
          (!hello.auth.method || hello.auth.method === 'token') &&
          Array.isArray(granted) &&
          scopes.every((s) => granted.includes(s)) &&
          Array.isArray(available) &&
          methods.every((m) => available.includes(m))
        if (!ready) return end(gatewayMessages.scope)
        if (!command) return end(gatewayMessages.ok)
        const phase = hello.snapshot?.suspension?.phase
        if (phase && phase !== 'accepting') return fail()
        clearTimeout(timer)
        void command
          .check()
          .then(() => {
            if (!valid() || !sdk.connected) return fail()
            const host = new URL(endpoint.baseUrl).host
            const destination = '接続先 ' + host.replaceAll('.', '・')
            if (containsCredential(host, settings) || !command.review.safe(destination)) return fail()
            submitted = true
            executeTurn(
              sdk,
              row.model,
              command.text,
              {
                ...command.review,
                ask: (text, until, signal) => command.review.ask(destination + '\n' + text, until, signal),
              },
              connection.signal,
              valid,
              () => offset + performance.now(),
              (answer, issue) => {
                if (!valid()) return fail()
                if (!answer) return end(issue ?? uncertain)
                try {
                  command.display(answer)
                  end('')
                } catch {
                  fail()
                }
              },
            )
          })
          .catch(fail)
      },
      resolveClose: () => ({ retry: false, notify: true }),
      onClose: fail,
      onSocketFactoryError: fail,
      onConnectError: fail,
      onParseError: fail,
      onEvent: (e) => {
        if (command && (e.event === 'shutdown' || e.event === 'gateway.suspension')) fail()
      },
      onGap: fail,
      onCallbackError: fail,
    })
    signal.addEventListener('abort', cancel, { once: true })
    if (!valid()) return cancel()
    try {
      sdk.start()
    } catch {
      fail()
    }
  })
}
