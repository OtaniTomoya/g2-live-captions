import OpenAI, { APIConnectionTimeoutError, APIError } from 'openai'
import { zodResponseFormat, zodTextFormat } from 'openai/helpers/zod'
import type { ZodType } from 'zod'
import { activeLlm, credentialFor, originOf, redact, type Settings, validateLlmRecord } from '../config'
import { CUSTOM_PRESET_ID, isAllowedOrigin } from '../providers'

/**
 * LLM transport (SPEC §3, §6, §8) on the official `openai` SDK. The active LLM record and its key
 * are read from settings at call time; the key goes only to the record's own whitelisted origin
 * (credentialFor + isAllowedOrigin). No retries. Every request has a 30 s deadline that also
 * covers body/stream consumption. Error details are redacted; nothing is logged.
 */

export const LLM_DEADLINE_MS = 30_000

export type LlmKind = 'cue' | 'summary' | 'action'

export interface LlmCall {
  readonly kind: LlmKind
  readonly system: string
  readonly user: string
  readonly maxTokens: number
  /** Structured output (cue requests). Used as json_schema / json_object per the record's setting. */
  readonly schema?: { readonly name: string; readonly zod: ZodType } | undefined
}

export type LlmFailure =
  | 'config' // record missing/invalid or origin not whitelisted
  | 'noKey'
  | 'auth' // 401/403
  | 'notFound' // 404 (model or path)
  | 'rateLimit'
  | 'badRequest'
  | 'server'
  | 'network' // connection/CORS
  | 'timeout'
  | 'aborted'
  | 'empty' // no text
  | 'invalid' // output failed validation (set by callers)
  | 'cap' // call cap reached (set by callers)

/** `message` is a fixed code plus redacted, truncated detail; safe for the phone debug view. */
export class LlmError extends Error {
  constructor(
    readonly reason: LlmFailure,
    message: string,
  ) {
    super(message)
    this.name = 'LlmError'
  }
}

export interface LlmTransport {
  /** Cheap synchronous config check (no network); null = ready. */
  preflight(): LlmFailure | null
  /** One non-streamed request; resolves to the full text. Rejects with LlmError. */
  complete(call: LlmCall, signal: AbortSignal): Promise<string>
  /** One streamed request; onText gets the accumulated text after each delta. Rejects with LlmError. */
  stream(call: LlmCall, signal: AbortSignal, onText: (textSoFar: string) => void): Promise<string>
}

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export const realTimers: Timers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof globalThis.setTimeout>),
}

export interface TransportOptions {
  readonly fetch?: typeof globalThis.fetch | undefined
  readonly timers?: Timers | undefined
  readonly deadlineMs?: number | undefined
}

/** Origins whose chat API wants `max_completion_tokens` (rejects `max_tokens` on reasoning models). */
const MAX_COMPLETION_TOKENS_ORIGINS: ReadonlySet<string> = new Set(['https://api.openai.com'])

/** Rejects as soon as `signal` aborts, even if `p` never settles (stalled body/stream). */
function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    p.catch(() => {})
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      },
    )
  })
}

function classify(e: unknown, user: AbortSignal, deadline: AbortSignal, scrub: (t: string) => string): LlmError {
  if (e instanceof LlmError) return e
  if (user.aborted) return new LlmError('aborted', 'aborted')
  if (deadline.aborted || e instanceof APIConnectionTimeoutError) return new LlmError('timeout', 'timeout')
  const detail = scrub(e instanceof Error ? e.message : String(e))
  if (e instanceof APIError) {
    const s = e.status as number | undefined
    const reason: LlmFailure =
      s === undefined
        ? 'network'
        : s === 401 || s === 403
          ? 'auth'
          : s === 404
            ? 'notFound'
            : s === 429
              ? 'rateLimit'
              : s >= 500
                ? 'server'
                : 'badRequest'
    return new LlmError(reason, `${reason} ${s ?? ''}: ${detail}`)
  }
  return new LlmError('network', `network: ${detail}`)
}

type Resolved = {
  readonly s: Settings
  readonly r: NonNullable<ReturnType<typeof activeLlm>>
  readonly origin: string
  readonly key: string | null
}

/** Active record → what may be sent where, or why nothing may be sent. */
function resolveRecord(s: Settings): Resolved | LlmFailure {
  const r = activeLlm(s)
  if (!r) return 'config'
  const origin = originOf(r.endpoint.baseUrl)
  if (origin === null || !isAllowedOrigin(origin, 'llm') || r.endpoint.baseUrl.startsWith('wss:')) return 'config'
  const issues = validateLlmRecord(r)
  if (issues.some((i) => !i.field.endsWith('.apiKey'))) return 'config'
  if (issues.length > 0) return 'noKey'
  const key = credentialFor(r.endpoint)
  // Keyless is allowed only for custom records (SPEC §8); validateLlmRecord already enforces it.
  if (key === null && r.presetId !== CUSTOM_PRESET_ID) return 'noKey'
  return { s, r, origin, key }
}

async function consume<T>(
  stream: AsyncIterable<T> & { controller: AbortController },
  signal: AbortSignal,
  delta: (ev: T) => string,
  onText: (t: string) => void,
): Promise<string> {
  const it = stream[Symbol.asyncIterator]()
  let acc = ''
  let ended = false
  try {
    for (;;) {
      const n = await abortable(it.next(), signal)
      if (n.done) {
        ended = true
        return acc
      }
      const d = delta(n.value)
      if (d) {
        acc += d
        onText(acc)
      }
    }
  } finally {
    // Any early exit (abort, error event, throwing callback) closes the HTTP stream.
    if (!ended) {
      stream.controller.abort()
      Promise.resolve(it.return?.()).catch(() => {})
    }
  }
}

export function createLlmTransport(getSettings: () => Settings, opts: TransportOptions = {}): LlmTransport {
  const timers = opts.timers ?? realTimers
  const deadlineMs = opts.deadlineMs ?? LLM_DEADLINE_MS

  async function run(call: LlmCall, user: AbortSignal, onText: ((t: string) => void) | null): Promise<string> {
    const res = resolveRecord(getSettings())
    if (typeof res === 'string') throw new LlmError(res, res)
    const { s, r, origin, key } = res
    const scrub = (t: string) => redact(t, s).slice(0, 200)
    const dl = new AbortController()
    const timer = timers.setTimeout(() => dl.abort(new Error('timeout')), deadlineMs)
    const signal = AbortSignal.any([user, dl.signal])
    try {
      const client = new OpenAI({
        // Keyless custom endpoints (SPEC §8): placeholder satisfies the SDK; the header is removed.
        apiKey: key ?? 'keyless',
        baseURL: r.endpoint.baseUrl,
        organization: null,
        project: null,
        dangerouslyAllowBrowser: true,
        maxRetries: 0,
        timeout: deadlineMs,
        logLevel: 'off',
        fetch: opts.fetch,
        defaultHeaders: key === null ? { Authorization: null } : undefined,
      })
      const reqOpts = { signal }
      if (r.apiStyle === 'responses') {
        const text =
          call.schema === undefined
            ? undefined
            : r.structuredOutput === 'json_schema'
              ? { format: zodTextFormat(call.schema.zod, call.schema.name) }
              : r.structuredOutput === 'json_object'
                ? { format: { type: 'json_object' as const } }
                : undefined
        const body = {
          model: r.model,
          instructions: call.system,
          input: call.user,
          max_output_tokens: call.maxTokens,
          store: false,
          ...(text ? { text } : {}),
        }
        if (onText === null) {
          const out = await abortable(client.responses.create({ ...body, stream: false }, reqOpts), signal)
          return out.output_text ?? ''
        }
        const stream = await abortable(client.responses.create({ ...body, stream: true }, reqOpts), signal)
        return await consume(
          stream,
          signal,
          (ev) => {
            if (ev.type === 'response.output_text.delta') return ev.delta
            if (ev.type === 'error' || ev.type === 'response.failed')
              throw new LlmError('server', 'server: stream error event')
            return ''
          },
          onText,
        )
      }
      const response_format =
        call.schema === undefined
          ? undefined
          : r.structuredOutput === 'json_schema'
            ? zodResponseFormat(call.schema.zod, call.schema.name)
            : r.structuredOutput === 'json_object'
              ? { type: 'json_object' as const }
              : undefined
      const body = {
        model: r.model,
        messages: [
          { role: 'system' as const, content: call.system },
          { role: 'user' as const, content: call.user },
        ],
        ...(MAX_COMPLETION_TOKENS_ORIGINS.has(origin)
          ? { max_completion_tokens: call.maxTokens }
          : { max_tokens: call.maxTokens }),
        ...(response_format ? { response_format } : {}),
      }
      if (onText === null) {
        const out = await abortable(client.chat.completions.create({ ...body, stream: false }, reqOpts), signal)
        return out.choices[0]?.message?.content ?? ''
      }
      const stream = await abortable(client.chat.completions.create({ ...body, stream: true }, reqOpts), signal)
      return await consume(stream, signal, (c) => c.choices[0]?.delta?.content ?? '', onText)
    } catch (e) {
      throw classify(e, user, dl.signal, scrub)
    } finally {
      timers.clearTimeout(timer)
    }
  }

  return {
    preflight() {
      const res = resolveRecord(getSettings())
      return typeof res === 'string' ? res : null
    },
    complete: (call, signal) => run(call, signal, null),
    stream: (call, signal, onText) => run(call, signal, onText),
  }
}
