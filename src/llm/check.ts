import type { LlmRecord, Settings } from '../config'
import { type AppDB, type Receipt, takeDailyCall } from '../db'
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
  invalid: 'AIの応答を読み取れません。通信状態と接続先の設定を確認してください',
  cap: 'AIの呼び出し上限に達しています',
}

export const LLM_TEST_OK = '接続できました'
/** Test OK, but the model rejected the 考える量 parameter (SPEC §8): shown as a note. */
export const LLM_EFFORT_UNSUPPORTED = 'このモデルは考える量の指定に対応していません'
export const LLM_TEST_MAX_TOKENS = 16

/** Both phone checks spend one daily call after configuration has passed. */
export async function reserveCheck(
  db: AppDB,
  now: () => number,
  cap: () => number,
  signal?: AbortSignal,
  unavailable?: () => string | null,
  receipt?: Receipt,
): Promise<string | null> {
  let refused: string | null = null
  try {
    const { ok } = await takeDailyCall(db, now, cap, signal, {
      receipt,
      validate: () => {
        refused = unavailable?.() ?? null
        if (refused) throw new Error('check cancelled')
      },
    })
    if (signal?.aborted) return LLM_FAILURE_MESSAGE.aborted
    return ok ? null : LLM_FAILURE_MESSAGE.cap
  } catch {
    if (refused) return refused
    return signal?.aborted
      ? LLM_FAILURE_MESSAGE.aborted
      : 'AIの利用回数を記録できないため、送信を中止しました。時間をおいて再試行してください'
  }
}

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
  opts: TransportOptions & {
    db: AppDB
    now?: () => number
    dailyCap?: () => number
    signal?: AbortSignal
    transport?: LlmTransport
  },
): Promise<{ readonly ok: boolean; readonly message: string; readonly note?: string }> {
  const s = withActiveLlm(settings, record)
  let effortUnsupported = false
  const transport =
    opts.transport ??
    createLlmTransport(() => s, {
      ...opts,
      onEffortUnsupported: () => {
        effortUnsupported = true
      },
    })
  const okResult = () =>
    effortUnsupported
      ? { ok: true, message: LLM_TEST_OK, note: LLM_EFFORT_UNSUPPORTED }
      : { ok: true, message: LLM_TEST_OK }
  const pre = transport.preflight()
  if (pre !== null) return { ok: false, message: LLM_FAILURE_MESSAGE[pre] }
  const receipt: Receipt = {}
  const denied = await reserveCheck(
    opts.db,
    opts.now ?? Date.now,
    opts.dailyCap ?? (() => settings.caps.dailyCalls),
    opts.signal,
    undefined,
    receipt,
  )
  if (denied) return { ok: false, message: denied }
  try {
    await transport.complete(
      { receipt, kind: 'action', system: 'Reply with OK.', user: 'OK', maxTokens: LLM_TEST_MAX_TOKENS },
      opts.signal ?? new AbortController().signal,
    )
    return okResult()
  } catch (e) {
    const reason: LlmFailure = e instanceof LlmError ? e.reason : 'network'
    if (reason === 'empty') return okResult()
    return { ok: false, message: LLM_FAILURE_MESSAGE[reason] }
  }
}
