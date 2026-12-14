import type { LlmRecord, Settings } from '../config'
import { createLlmTransport, LlmError, type LlmFailure, type LlmTransport, type TransportOptions } from './client'

/**
 * §8 test connection for one LLM record: one request with max 16 output tokens (the Responses API
 * minimum; chat accepts it too) through the same
 * transport as real calls (key only to the record's own origin). Proves reachability only: an
 * empty answer counts as reachable (reasoning models may spend the budget on reasoning).
 */

/** Phone text per failure (ja, fixed; never server text). Also used by 動作チェック stage 5. */
export const LLM_FAILURE_MESSAGE: Readonly<Record<LlmFailure, string>> = {
  config: 'AIの接続先が未設定です',
  noKey: 'APIキーを入力してください',
  auth: '接続を拒否されました。APIキーを確認してください',
  notFound: 'モデル名または接続先が見つかりません',
  rateLimit: '利用上限に達しています。プランか時間をおいて確認してください',
  badRequest: '要求を受け付けませんでした。モデル名とAPI形式を確認してください',
  server: '接続先でエラーが起きました。時間をおいて再試行してください',
  network: 'ネットワークに接続できません。通信状態と接続先を確認してください',
  timeout: '応答がありません。時間をおいて再試行してください',
  aborted: '中止しました',
  empty: '応答が空でした。モデル名を確認してください',
  invalid: '応答の形式が正しくありません。設定の構造化出力を変えて試してください',
  cap: 'AIの呼び出し上限に達しています',
}

export const LLM_TEST_OK = '接続できました'
export const LLM_TEST_MAX_TOKENS = 16

/** Settings in which `record` is the active LLM record (unsaved form drafts included). */
export function withActiveLlm(settings: Settings, record: LlmRecord): Settings {
  return {
    ...settings,
    llmProviders: [record, ...settings.llmProviders.filter((r) => r.id !== record.id)],
    activeLlmId: record.id,
  }
}

export async function testLlmConnection(
  record: LlmRecord,
  settings: Settings,
  opts: TransportOptions & { signal?: AbortSignal; transport?: LlmTransport } = {},
): Promise<{ readonly ok: boolean; readonly message: string }> {
  const s = withActiveLlm(settings, record)
  const transport = opts.transport ?? createLlmTransport(() => s, opts)
  const pre = transport.preflight()
  if (pre !== null) return { ok: false, message: LLM_FAILURE_MESSAGE[pre] }
  try {
    await transport.complete(
      { kind: 'action', system: 'Reply with OK.', user: 'OK', maxTokens: LLM_TEST_MAX_TOKENS },
      opts.signal ?? new AbortController().signal,
    )
    return { ok: true, message: LLM_TEST_OK }
  } catch (e) {
    const reason: LlmFailure = e instanceof LlmError ? e.reason : 'network'
    if (reason === 'empty') return { ok: true, message: LLM_TEST_OK }
    return { ok: false, message: LLM_FAILURE_MESSAGE[reason] }
  }
}
