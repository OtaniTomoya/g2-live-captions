import type { LlmRecord, Settings } from '../config'
import { createLlmTransport, LlmError, type LlmFailure, type TransportOptions } from './client'

/**
 * §8 test connection for one LLM record: one request, ≤ 16 output tokens, through the same
 * transport as real calls (key only to the record's own origin). Proves reachability only; an
 * empty answer counts as reachable (reasoning models may spend the tiny budget on reasoning).
 */

export const LLM_TEST_MESSAGE: Readonly<Record<LlmFailure | 'ok', string>> = {
  ok: '接続できました',
  config: 'キーまたは接続先が未設定です',
  noKey: 'APIキーを入力してください',
  auth: '接続を拒否されました。APIキーを確認してください',
  notFound: 'モデル名または接続先が見つかりません',
  rateLimit: '利用上限に達しています。プランか時間をおいて確認してください',
  badRequest: '要求を受け付けませんでした。モデル名とAPI形式を確認してください',
  server: '接続先でエラーが起きました。時間をおいて再試行してください',
  network: 'ネットワークに接続できません。通信状態と接続先を確認してください',
  timeout: '応答がありません。時間をおいて再試行してください',
  aborted: '中止しました',
  empty: '接続できました',
  invalid: '応答の形式が正しくありません',
  cap: 'AIの呼び出し上限に達しています',
}

export const LLM_TEST_MAX_TOKENS = 16

export async function testLlmConnection(
  record: LlmRecord,
  settings: Settings,
  opts: TransportOptions & { signal?: AbortSignal } = {},
): Promise<{ readonly ok: boolean; readonly message: string }> {
  const s: Settings = {
    ...settings,
    llmProviders: [record, ...settings.llmProviders.filter((r) => r.id !== record.id)],
    activeLlmId: record.id,
  }
  const transport = createLlmTransport(() => s, opts)
  const pre = transport.preflight()
  if (pre !== null) return { ok: false, message: LLM_TEST_MESSAGE[pre] }
  try {
    await transport.complete(
      { kind: 'action', system: 'Reply with OK.', user: 'OK', maxTokens: LLM_TEST_MAX_TOKENS },
      opts.signal ?? new AbortController().signal,
    )
    return { ok: true, message: LLM_TEST_MESSAGE.ok }
  } catch (e) {
    const reason: LlmFailure = e instanceof LlmError ? e.reason : 'network'
    if (reason === 'empty') return { ok: true, message: LLM_TEST_MESSAGE.ok }
    return { ok: false, message: LLM_TEST_MESSAGE[reason] }
  }
}
