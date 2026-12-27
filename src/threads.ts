import type OpenAI from 'openai'
import { Stream } from 'openai/core/streaming'
import { z } from 'zod'
import { agentIssue, agentMessages } from './agent'
import { type AgentRecord, credentialFor, documentCredential, redact, type Settings, unsafeModelLabel } from './config'
import { abortable } from './llm/client'
import { limitedBody } from './search'

const session = z.object({ id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/), title: z.string().nullish() })
const message = z.object({ role: z.enum(['assistant', 'user']), content: z.string().trim().min(1) })
export type Thread = { record: AgentRecord; id: string; title: string; alteredTitle?: true }
export type Preview = z.infer<typeof message>
type Query = { offset: number } | { title: string } | { thread: Thread }
type Result = { error: string } | { threads: Thread[]; next: boolean } | { selected: Thread; messages: Preview[] }
export function usable(s: Settings, row: AgentRecord, thread?: Thread) {
  return (
    !s.privateMode &&
    s.agents.includes(row) &&
    row.kind === 'hermes' &&
    !agentIssue(row, s) &&
    (!thread || (thread.record === row && session.safeParse(thread).success && !unsafeModelLabel(thread.id, s)))
  )
}
export function validTitle(value: string, s: Settings) {
  return (
    !!value.trim() &&
    value.length <= 80 &&
    !/[\p{Cc}\p{Cf}]/u.test(value) &&
    !documentCredential(value, s) &&
    !documentCredential(value.normalize('NFKC'), s)
  )
}
const failure = 'スレッドを確認できませんでした。接続先で状態を確認してください。'
function problem(status: number) {
  if (status === 401 || status === 403) return agentMessages.auth
  if (status === 429) return agentMessages.busy
  if (status === 404) return 'スレッドか機能が見つかりません（404）。接続先と一覧を確認してください。'
  return '接続先でエラーが発生しました。接続先で状況を確認してください。'
}
function request(row: AgentRecord, path: string, signal: AbortSignal, send: typeof fetch, body?: object) {
  const key = credentialFor(row.endpoint)
  if (!key) throw Error()
  return abortable(
    send(new URL('/api/sessions' + path, row.endpoint.baseUrl).href, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + key, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal,
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    }),
    signal,
  )
}
export async function threads(
  s: Settings,
  row: AgentRecord,
  q: Query,
  parent: AbortSignal,
  send: typeof fetch = fetch,
): Promise<Result> {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(10000)])
  const error = { error: failure }
  if (signal.aborted || !usable(s, row, 'thread' in q ? q.thread : undefined)) return error
  const parse = (value: unknown) => {
    const { id, title } = session.parse(value)
    if (unsafeModelLabel(id, s)) throw Error()
    const visible = redact(title?.trim() || '無題', s)
      .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
      .slice(0, 160)
    return { record: row, id, title: visible, ...(title && title !== visible ? { alteredTitle: true as const } : {}) }
  }
  try {
    let path = ''
    if ('offset' in q) {
      if (!Number.isSafeInteger(q.offset) || q.offset < 0 || q.offset > 1000000) return error
      path = '?limit=20&offset=' + q.offset
    } else if ('thread' in q) path = '/' + q.thread.id + '/messages?order=latest&limit=20&inline_images=false'
    else if (!validTitle(q.title, s)) return error
    const res = await request(row, path, signal, send, 'title' in q ? { title: q.title.trim() } : undefined)
    if (!res.ok) {
      void res.body?.cancel().catch(() => {})
      return { error: problem(res.status) }
    }
    const data = await abortable(limitedBody(res, signal, 2097152).json(), signal)
    signal.throwIfAborted()
    if ('title' in q) {
      const selected = parse(data.session)
      if (res.status !== 201 || selected.title !== q.title.trim()) return error
      return { selected, messages: [] }
    }
    const items = z.array(z.unknown()).parse(data.data)
    if ('offset' in q) {
      if (items.length > 200) return error
      const threads = items.map(parse)
      if (new Set(threads.map((t) => t.id)).size !== threads.length) return error
      return { threads, next: z.boolean().parse(data.has_more) }
    }
    if (data.session_id !== q.thread.id) return error
    const messages = items.slice(-20).flatMap((item) => {
      const result = message.safeParse(item)
      return result.success ? [{ role: result.data.role, content: redact(result.data.content, s).slice(0, 2000) }] : []
    })
    return { selected: q.thread, messages }
  } catch {
    return error
  }
}

const packet = z.object({ session_id: z.string(), run_id: z.string().min(1), message_id: z.string().min(1).optional() })
export async function resumeThread(
  client: OpenAI,
  thread: Thread,
  text: string,
  signal: AbortSignal,
  send: typeof fetch,
  check: () => void,
  display: (value: string, final: boolean) => void,
) {
  check()
  const res = await request(thread.record, '/' + thread.id + '/chat/stream', signal, send, { input: text }).catch(
    () => null,
  )
  if (!res) {
    signal.throwIfAborted()
    return '接続できませんでした。実行結果は不明です。'
  }
  check()
  if (!res.ok) {
    void res.body?.cancel().catch(() => {})
    return problem(res.status)
  }
  const incomplete = '回答が完了しませんでした。接続先で実行結果を確認してください。'
  const stream = Stream.fromSSEResponse<unknown>(
    limitedBody(res, signal, 2097152),
    new AbortController(),
    client,
    true,
    'events',
  )
  let run: string | undefined
  let id: string | undefined
  let body = ''
  let final = ''
  try {
    for await (const raw of stream) {
      check()
      const { event, data } = z.object({ event: z.string(), data: packet.loose() }).parse(raw)
      run ??= data.run_id
      if (run !== data.run_id || data.session_id !== thread.id) throw Error()
      if (event === 'run.started') continue
      if (event === 'message.started') {
        const start = z.object({ id: z.string().min(1), role: z.literal('assistant') }).parse(data.message)
        if (id || (data.message_id && data.message_id !== start.id)) throw Error()
        id = start.id
        continue
      }
      if (event === 'run.failed') return '接続先の処理に失敗しました。接続先で状況を確認してください。'
      if (event === 'run.cancelled' || event === 'run.queued') return incomplete
      if (event === 'assistant.delta' || event === 'assistant.completed' || event === 'run.completed') {
        id ??= data.message_id
        if (!id || id !== data.message_id) throw Error()
        if (event === 'run.completed') {
          if (!final) throw Error()
          display(final, true)
          return
        }
        if (final) throw Error()
        if (event === 'assistant.completed') final = z.string().trim().min(1).max(16000).parse(data.content)
        else {
          body += z.string().parse(data.delta)
          if (body.length > 16000) throw Error()
          display(body, false)
        }
      } else if (!event.startsWith('tool.') && event !== 'assistant.commentary') throw Error()
    }
  } catch (error) {
    signal.throwIfAborted()
    if (!(error instanceof TypeError)) throw error
  }
  return incomplete
}
