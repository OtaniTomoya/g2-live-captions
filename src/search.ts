import { z } from 'zod'
import { credentialFor, type SearchConfig, type SearchService, searchSchema } from './config'
import { type AppDB, localDay, validCallCount } from './db'
import { TAVILY } from './providers'

export const searchNames = { tavily: 'Tavily', searxng: 'SearXNG' }
export const testQuery = 'Web standards'
export const searchMessages = {
  config: '検索先とキーを確認して保存してください。',
  cancelled: '検索を中止しました。',
  limit: '今日のウェブ検索の上限に達しました。',
  day: '日付が変わりました。今日の利用回数を確認してください。',
  forbidden: 'SearXNG のアクセス権とJSON形式の許可を確認してください。',
  server: '検索先で問題が発生しました。時間をおいてください。',
  request: '検索先がリクエストを受け付けませんでした。接続設定を確認してください。',
  usage: '検索回数を記録できません。日付と端末の保存状態を確認してください。',
  auth: '検索先の認証に失敗しました。キーやアクセス権を確認してください。',
  quota: 'Tavily の利用上限に達しました。契約と課金上限を確認してください。',
  rate: '検索先の利用制限中です。時間をおいてください。',
  invalid: '検索結果を読み取れません。接続先のJSON対応を確認してください。',
  network: '検索先に接続できません。通信環境と接続先の設定を確認してください。',
  timeout: '検索が時間内に終わりませんでした。',
}
type Failure = keyof typeof searchMessages
const response = z.object({ results: z.array(z.unknown()) })
const resultSchema = z.object({
  title: z.string(),
  url: z.url({ protocol: /^https?$/ }).max(2048),
  content: z.string().nullish(),
})
export type Hit = { title: string; url: string; content: string }
type Result = { ok: true; hits: Hit[] } | { ok: false; reason: Failure }
export interface SearchContext {
  rejectHit?: (hit: Hit) => boolean
  db: AppDB
  signal: AbortSignal
  automatic?: boolean
  eligible?: () => boolean
  current: () => SearchConfig | undefined
}
export function searchCount(row: { searchCalls?: number }) {
  const count = row.searchCalls === undefined ? 0 : row.searchCalls
  return validCallCount(count) ? count : null
}

class Ineligible extends Error {}
// Count attempts independently of LLM receipts. Abort a stale write before commit.
async function reserve(ctx: SearchContext, config: SearchConfig, day: string) {
  const { db, signal, current } = ctx
  function check() {
    if (ctx.eligible?.() === false) throw new Ineligible()
    if (signal.aborted || current() !== config || localDay(Date.now()) !== day) throw new Error()
  }
  return db.transaction('rw', db.usage, db.deletion, async () => {
    check()
    if (await db.deletion.get('all')) throw new Error()
    const row = (await db.usage.get(day)) ?? { day, llmCalls: 0, costUsd: null }
    const count = searchCount(row)
    if (count === null) throw new Error()
    check()
    if (count >= config.daily) return null
    const auto = row.autoSearchCalls === undefined ? 0 : row.autoSearchCalls
    if (ctx.automatic) {
      if (!validCallCount(auto) || auto > count) throw new Error()
      if (count + 1 >= config.daily || auto >= 10) return null
    }
    await db.usage.put({ ...row, searchCalls: count + 1, ...(ctx.automatic ? { autoSearchCalls: auto + 1 } : {}) })
    check()
    return true
  })
}

export class BodyLimitExceeded extends Error {}
export function limitedBody(res: Response, signal: AbortSignal, limit = 512 * 1024) {
  if (!res.body) throw new Error()
  let bytes = 0
  return new Response(
    res.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          bytes += chunk.byteLength
          if (bytes > limit) throw new BodyLimitExceeded()
          controller.enqueue(chunk)
        },
      }),
      { signal },
    ),
  )
}
async function readHits(res: Response, signal: AbortSignal, reject?: SearchContext['rejectHit']): Promise<Hit[]> {
  const parsed = response.parse(await limitedBody(res, signal).json())
  const hits: Hit[] = []
  for (const raw of parsed.results.slice(0, 100)) {
    const result = resultSchema.safeParse(raw)
    if (!result.success) continue
    const { title, url, content } = result.data
    const link = new URL(url)
    if (link.username || link.password || link.href.length > 2048) continue
    if (reject?.({ title, url: link.href, content: content ?? '' })) continue
    hits.push({ title: title.slice(0, 200), url: link.href, content: (content ?? '').slice(0, 1000) })
    if (hits.length === 5) break
  }
  if (parsed.results.length && !hits.length) throw new Error()
  return hits
}

/** Exactly one request, with no redirects, cookies or retries. */
export async function searchOnce(ctx: SearchContext, service: SearchService, query: string): Promise<Result> {
  const config = ctx.current()
  if (ctx.signal.aborted) return { ok: false, reason: 'cancelled' }
  if (
    !config?.enabled ||
    !searchSchema.safeParse(config).success ||
    (service !== config.primary && !config.backup) ||
    !query.trim() ||
    query.length > 500
  )
    return { ok: false, reason: 'config' }
  const key = credentialFor(config.tavily)
  const tavily = service === 'tavily'
  const origin = tavily ? TAVILY : config.searxng
  if (!origin || (tavily && !key)) return { ok: false, reason: 'config' }
  let failure: Failure = 'usage'
  const day = localDay(Date.now())
  const timeout = AbortSignal.timeout(10000)
  const signal = AbortSignal.any([ctx.signal, timeout])
  try {
    const reserved = await reserve({ ...ctx, signal }, config, day)
    if (signal.aborted || ctx.current() !== config) throw new Error()
    if (ctx.eligible?.() === false) return { ok: false, reason: 'cancelled' }
    if (!reserved) return { ok: false, reason: 'limit' }
    if (day !== localDay(Date.now())) throw new Error()
    failure = 'network'
    const res = await fetch(origin + '/search', {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal,
      ...(tavily
        ? {
            headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
            body: JSON.stringify({ query, search_depth: 'basic', max_results: 5 }),
          }
        : { body: new URLSearchParams({ q: query, format: 'json' }) }),
    })
    if (!res.ok || res.redirected || signal.aborted || ctx.current() !== config) {
      void res.body?.cancel().catch(() => {})
      if (res.status === 401 || res.status === 403) failure = tavily ? 'auth' : 'forbidden'
      else if (tavily && (res.status === 432 || res.status === 433)) failure = 'quota'
      else if (res.status === 429) failure = 'rate'
      else if (res.status >= 500) failure = 'server'
      else if (res.status >= 400) failure = 'request'
      throw new Error()
    }
    failure = 'invalid'
    const hits = await readHits(res, signal, ctx.rejectHit)
    if (signal.aborted || ctx.current() !== config) throw new Error()
    return { ok: true, hits }
  } catch (error) {
    return {
      ok: false,
      reason:
        error instanceof Ineligible || ctx.signal.aborted || ctx.current() !== config
          ? 'cancelled'
          : timeout.aborted
            ? 'timeout'
            : failure === 'usage' && day !== localDay(Date.now())
              ? 'day'
              : failure,
    }
  }
}
