import { z } from 'zod'
import { containsStoredKey, type Settings, scriptServiceRecord } from './config'
import { abortable } from './llm/client'
import { scriptOrigin } from './providers'
import { normalizeScript, scriptProblem } from './script'
import { limitedBody } from './search'
import { scriptContainsSecret } from './secret-formats'

export type ScriptService = NonNullable<Settings['scriptService']>
export type RemoteScript = { body: string; tag: string }
const version = z.string().regex(/^"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}"$/)
export const uncertain = '削除できたか確認できません。台本を取得し直してください。'
export const changed = '台本が変わりました。取得し直してください。'
const invalid = '台本の形式、文字数、キーに似た文字列がないかを転送元で確認してください。'
export function safeScript(text: string, s: Settings) {
  return !scriptProblem(text) && !scriptContainsSecret(text) && !containsStoredKey(text, s)
}
export async function transfer(
  service: ScriptService,
  current: () => Settings,
  signal: AbortSignal,
  remove?: RemoteScript,
): Promise<RemoteScript | string | null> {
  const valid = () => !signal.aborted && current().scriptService === service && scriptOrigin() === service.origin
  if (!valid() || !scriptServiceRecord.safeParse(service).success || (remove && !version.safeParse(remove.tag).success))
    return '台本の接続設定を確認してください。'
  const limit = AbortSignal.any([signal, AbortSignal.timeout(15000)])
  try {
    const res = await abortable(
      fetch(service.origin + '/agent/script', {
        method: remove ? 'DELETE' : 'GET',
        headers: { 'x-license-key': service.apiKey, ...(remove && { 'If-Match': remove.tag }) },
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        redirect: 'error',
        signal: limit,
      }),
      limit,
    )
    if (!valid() || remove || res.status !== 200) {
      void res.body?.cancel().catch(() => {})
      if (!valid()) return remove ? uncertain : changed
      if (res.status === 403 || res.status === 401) return '専用キーと接続先を確認してください。'
      if (res.status === 429) return '利用回数の上限です。少し待ってからお試しください。'
      if (res.status === 404) return 'サーバーに台本はありません。'
      if (res.status === 412) return changed
      if (remove) return res.status === 204 ? null : uncertain
      return '台本を取得できませんでした。'
    }
    const tag = version.safeParse(res.headers.get('etag')).data
    if (!tag || res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'text/markdown') {
      void res.body?.cancel().catch(() => {})
      return invalid
    }
    const bytes = await abortable(limitedBody(res, limit, 240000).arrayBuffer(), limit)
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    if (!valid() || !safeScript(raw, current())) return invalid
    return { tag, body: normalizeScript(raw) }
  } catch {
    return remove ? uncertain : '台本を取得できませんでした。通信状態と転送元の台本を確認してください。'
  }
}
