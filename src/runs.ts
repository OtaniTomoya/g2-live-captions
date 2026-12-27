import type OpenAI from 'openai'
import { Stream } from 'openai/core/streaming'
import { z } from 'zod'
import { approvalDecision, type Choice, reviewable } from './approval'
import { abortable } from './llm/client'
import { limitedBody } from './search'

export interface RunReview {
  safe: (s: string) => boolean
  ask: (text: string, until: number, signal: AbortSignal) => Promise<Choice | 'expired'>
}
const fresh = z.object({
  run_id: z.string().regex(/^run_[a-f0-9]{32}$/),
  replayed: z.literal(false),
  status: z.enum(['started', 'queued']),
})
const packet = z.object({ event: z.string(), run_id: z.string() })
const final = z.object({
  output: z.string().trim().min(1).max(16000),
  completed: z.literal(true),
  partial: z.literal(false),
  interrupted: z.literal(false),
})
const changed = '承認内容を確認できません。接続先で状況を確認してください。'
export async function runWithReview(
  client: OpenAI,
  text: string,
  review: RunReview,
  send: typeof fetch,
  check: () => void,
  signal: AbortSignal,
  display: (s: string, final: boolean) => void,
) {
  const call = async (path: string, body?: unknown) => {
    check()
    const res = await abortable(
      send(client.baseURL + '/runs' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          Authorization: 'Bearer ' + client.apiKey,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal,
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
      }),
      signal,
    )
    check()
    if (!res.ok) {
      void res.body?.cancel().catch(() => {})
      throw Error()
    }
    return res
  }
  const json = (r: Response) => abortable(limitedBody(r, signal).json(), signal)
  const start = await call('', { input: text })
  if (start.status !== 202 || start.headers.get('Idempotency-Replayed') === 'true') throw Error()
  const { run_id } = fresh.parse(await json(start))
  const path = '/' + run_id
  const response = await call(path + '/events')
  const stream = Stream.fromSSEResponse<unknown>(
    limitedBody(response, signal, 2 * 1024 * 1024),
    new AbortController(),
    client,
    false,
    'events',
  )
  let answer = ''
  const seen = new Set<string>()
  for await (const raw of stream) {
    check()
    const event = packet.parse(raw)
    if (event.run_id !== run_id) throw Error()
    if (event.event === 'message.delta') {
      answer += z.object({ delta: z.string() }).parse(raw).delta
      if (answer.length > 16000) throw Error()
      display(answer, false)
    } else if (event.event === 'approval.request') {
      const reload = async () => json(await call(path))
      const began = performance.now()
      const request = reviewable(run_id, raw, await reload(), review.safe)
      check()
      if (!request) return changed
      const id = request.run.pending_controls[0].prompt_id
      if (seen.has(id) || seen.size >= 5) return changed
      seen.add(id)
      const until = began + request.seconds * 1000
      const decide = approvalDecision(
        request.run,
        reload,
        async (body) => {
          const result = await json(await call(path + '/approval', body))
          z.object({ run_id: z.literal(run_id), prompt_id: z.literal(id), status: z.literal('resolved') }).parse(result)
        },
        () => choice !== 'once' || performance.now() < until,
      )
      if (performance.now() >= until) return changed
      const choice = await abortable(review.ask(request.text, until, signal), signal)
      check()
      if (!(await decide(choice === 'expired' ? 'deny' : choice))) return changed
      if (choice === 'expired') return '時間切れで操作を拒否しました。'
      if (choice === 'deny') return '操作を拒否しました。'
      answer = ''
    } else if (event.event === 'run.completed') {
      display(final.parse(raw).output, true)
      return null
    } else if (['run.failed', 'run.interrupted', 'run.cancelled', 'error', 'clarify.request'].includes(event.event))
      throw Error()
  }
  throw Error()
}
