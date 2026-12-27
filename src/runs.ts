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
  admission_id: z.string().optional(),
  session_id: z.string().optional(),
  execution_generation: z.int().optional(),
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
  const admission = fresh.parse(await json(start))
  const { run_id } = admission
  const path = '/' + run_id
  const response = await call(path + '/events')
  // Continue observing the bounded response even while awaiting the user's gesture.
  const [events, monitor] = limitedBody(response, signal, 2 * 1024 * 1024).body!.tee()
  const disconnected = new AbortController()
  const lost = () => disconnected.abort()
  void monitor.pipeTo(new WritableStream(), { signal }).then(lost, lost)
  const connected = AbortSignal.any([signal, disconnected.signal])
  const stream = Stream.fromSSEResponse<unknown>(new Response(events), new AbortController(), client, false, 'events')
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
      const reload = async () => {
        connected.throwIfAborted()
        const value = await abortable(call(path).then(json), connected)
        for (const key of ['session_id', 'admission_id', 'execution_generation'] as const)
          if (admission[key] !== undefined && admission[key] !== value[key]) throw Error()
        return value
      }
      const began = performance.now()
      const request = reviewable(run_id, raw, await reload(), review.safe)
      check()
      if (!request) return changed
      // The initial 202 can omit all three. Bind the first validated status for the entire run.
      admission.session_id ??= request.run.session_id
      admission.admission_id ??= request.run.admission_id
      admission.execution_generation ??= request.run.execution_generation
      const id = request.run.pending_controls[0].prompt_id
      if (seen.has(id) || seen.size >= 5) return changed
      seen.add(id)
      const until = began + request.seconds * 1000
      const choice =
        performance.now() >= until ? 'expired' : await abortable(review.ask(request.text, until, connected), connected)
      check()
      const decide = approvalDecision(
        request.run,
        reload,
        async (body) => {
          connected.throwIfAborted()
          const result = await json(await call(path + '/approval', body))
          z.object({ run_id: z.literal(run_id), prompt_id: z.literal(id), status: z.literal('resolved') }).parse(result)
        },
        () => choice !== 'once' || performance.now() < until,
      )
      const posted = await decide(choice === 'expired' ? 'deny' : choice)
      if (!posted) return changed
      if (choice !== 'deny' && posted === 'deny') return '時間切れで操作を拒否しました。'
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
