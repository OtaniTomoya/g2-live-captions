import { z } from 'zod'
import {
  type AgentRecord,
  agentRecord,
  applyEndpointEdit,
  credentialFor,
  type Settings,
  unsafeModelLabel,
} from './config'
import { abortable } from './llm/client'
import { agentBases } from './providers'
import { limitedBody } from './search'

export type AgentKind = AgentRecord['kind']
export const agentTypes = { hermes: 'Hermes', openclaw: 'OpenClaw', model: 'その他のモデル' } as const
export function agentBase(kind: AgentKind, input: string) {
  const raw = input.trim().replace(/\/$/, '')
  return agentBases(kind).find((base) => raw === base || (base.endsWith('/v1') && base.slice(0, -3) === raw))
}
export function agentIssue(record: AgentRecord, settings: Settings) {
  if (!agentRecord.safeParse(record).success) return '接続設定の入力内容を確認してください。'
  const { kind, endpoint, label, model } = record
  if (agentBase(kind, endpoint.baseUrl) !== endpoint.baseUrl) return 'この版では許可されていない接続先です。'
  const key = credentialFor(endpoint)
  if (!key || !/^[!-~]+$/.test(key)) return '専用のキーを入力してください。'
  if (!label.trim() || unsafeModelLabel(label, settings) || label.includes(key))
    return 'キーを含まない表示名を入力してください。'
  if (kind === 'model' && !model.trim()) return '接続するモデル名を入力してください。'
  if (
    (kind === 'openclaw' && model && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(model)) ||
    (kind === 'hermes' && model) ||
    unsafeModelLabel(model, settings) ||
    model.includes(key)
  )
    return 'モデル名またはエージェントIDを確認してください。'
  return null
}
export function agentEdit(previous: AgentRecord | undefined, kind: AgentKind, base: string, key: string) {
  const blank = { apiKey: '', baseUrl: '', keyOrigin: '' }
  const url = agentBase(kind, base)
  if (!url) return blank
  return applyEndpointEdit(
    previous?.kind === kind && previous.endpoint.baseUrl === url ? previous.endpoint : blank,
    url,
    key,
  )
}

const models = z.object({
  data: z.preprocess(
    (data) => (Array.isArray(data) && data.length <= 4096 ? data : null),
    z.array(z.object({ id: z.string().trim().min(1) })).min(1),
  ),
})
export const agentMessages = {
  ok: 'モデル一覧を取得できました。質問やコマンドは送っていません。',
  auth: 'キーが拒否されました。入力内容と権限を確認してください。',
  missing: 'モデル一覧が見つかりません（404）。接続先を確認してください。',
  busy: '利用上限に達しました。時間をおいてお試しください。',
  timeout: '接続確認が時間内に終わりませんでした。',
  network: '接続できませんでした。通信状態と接続先を確認してください。',
  incompatible: 'モデル一覧の形式に対応していません。',
  invalid: 'モデル一覧を確認できませんでした。',
  cancelled: '接続確認を中止しました。',
}
export async function testAgent(settings: Settings, id: string, parent: AbortSignal, send: typeof fetch = fetch) {
  const record = settings.agents.find((a) => a.id === id)
  if (!record) return agentMessages.cancelled
  const issue = agentIssue(record, settings)
  if (issue) return issue
  const key = credentialFor(record.endpoint)
  if (!key || parent.aborted) return agentMessages.cancelled
  const signal = AbortSignal.any([parent, AbortSignal.timeout(10000)])
  let received = false
  try {
    const res = await abortable(
      send(record.endpoint.baseUrl + '/models', {
        headers:
          record.endpoint.baseUrl === 'https://api.anthropic.com/v1'
            ? {
                Accept: 'application/json',
                'x-api-key': key,
                'anthropic-version': '2023-06-01',
                'anthropic-dangerous-direct-browser-access': 'true',
              }
            : { Authorization: 'Bearer ' + key, Accept: 'application/json' },
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        signal,
      }),
      signal,
    )
    signal.throwIfAborted()
    if (!res.ok) {
      void res.body?.cancel().catch(() => {})
      if (res.status === 401 || res.status === 403) return agentMessages.auth
      if (res.status === 404) return agentMessages.missing
      if (res.status === 429) return agentMessages.busy
      return agentMessages.network
    }
    received = true
    const data = await abortable(limitedBody(res, signal, 2 * 1024 * 1024).json(), signal)
    signal.throwIfAborted()
    return models.safeParse(data).success ? agentMessages.ok : agentMessages.incompatible
  } catch {
    return parent.aborted
      ? agentMessages.cancelled
      : signal.aborted
        ? agentMessages.timeout
        : received
          ? agentMessages.invalid
          : agentMessages.network
  }
}
