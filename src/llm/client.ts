import OpenAI, { APIConnectionTimeoutError, APIError } from 'openai'
import { zodResponseFormat, zodTextFormat } from 'openai/helpers/zod'
import { type ZodType, z } from 'zod'
import { validPhoto } from '../chat-photo'
import {
  activeLlm,
  credentialFor,
  type Endpoint,
  isReducedEffort,
  type LlmApiStyle,
  type LlmUse,
  llmForUse,
  originOf,
  type ReasoningEffort,
  type Settings,
  unsafeModelLabel,
  validateLlmRecord,
} from '../config'
import type { Receipt } from '../db'
import { CUSTOM_PRESET_ID, isAllowedOrigin } from '../providers'
import { estimateUsd, officialBase, priceFor } from './pricing'

/**
 * LLM transport (SPEC §3, §6, §8) on the official `openai` SDK. The active LLM record and its key
 * are read from settings at call time; the key goes only to the record's own whitelisted origin
 * (credentialFor + isAllowedOrigin). No SDK retries. The §8 effort fallback shares the 30 s deadline that also
 * covers body/stream consumption. Discard all provider text on errors, including echoed prompts.
 */

export const LLM_DEADLINE_MS = 30_000

export type LlmKind = 'cue' | 'summary' | 'action'

export interface LlmCall {
  readonly photo?: string
  readonly receipt?: Receipt
  readonly kind: LlmKind
  /**
   * Which use's AI answers (SPEC §8.1): its record, model and 考える量. Absent = the default AI
   * record as stored (接続テスト of one record).
   */
  readonly use?: LlmUse | undefined
  readonly system: string
  readonly user: string
  readonly maxTokens: number
  /** End minutes must never resend the same speech (§18.2). */
  readonly singleAttempt?: boolean | 'history' | 'recap' | 'web' | 'references'
  readonly authorizeFetch?: () => Promise<boolean>
  readonly meetingValid?: () => boolean
  readonly rejectRedirects?: boolean
  readonly onHistoryEffortRejected?: () => void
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
  | 'invalid' // malformed response envelope or model output
  | 'cap' // call cap reached (set by callers)

function safeHttpStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined
}

/** Only application-defined reasons and HTTP status numbers can enter diagnostics. */
export function llmDiagnostic(reason: LlmFailure, httpStatus?: number): string {
  const status = safeHttpStatus(httpStatus)
  return status === undefined ? reason : `${reason} HTTP ${status}`
}

export class LlmError extends Error {
  readonly httpStatus: number | undefined
  constructor(
    readonly reason: LlmFailure,
    httpStatus?: number,
  ) {
    super(llmDiagnostic(reason, httpStatus))
    this.httpStatus = safeHttpStatus(httpStatus)
    this.name = 'LlmError'
  }
}

export interface LlmTransport {
  /** Forget model-specific fallbacks on full data deletion. */
  clearPrivateData?(): void
  /** Cheap synchronous config check (no network) for a use (absent = default record); null = ready. */
  preflight(use?: LlmUse): LlmFailure | null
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
  /** A request was retried without the 考える量 parameter (model rejected it; SPEC §8). */
  readonly onEffortUnsupported?: (() => void) | undefined
}

/** Effort-param style per origin (SPEC §8 考える量 table). Absent origin = OpenAI style. */
type EffortStyle = 'reasoning_effort' | 'reasoning_object' | 'none'
const EFFORT_STYLE: Readonly<Record<string, EffortStyle>> = {
  'https://openrouter.ai': 'reasoning_object',
  'https://api.anthropic.com': 'none',
}
/** Origins whose reasoning_effort takes only low/medium/high: minimal is sent as low. */
const NO_MINIMAL_ORIGINS: ReadonlySet<string> = new Set([
  'https://api.x.ai',
  'https://api.groq.com',
  'https://api.together.xyz',
  'https://api.fireworks.ai',
])

/**
 * Request-body fields for 考える量 (SPEC §8): `{}` for auto or a provider without the parameter.
 * Chat: `reasoning_effort`, or `reasoning:{effort}` on OpenRouter; Responses: `reasoning:{effort}`.
 */
export function reasoningParams(
  origin: string,
  apiStyle: LlmApiStyle,
  effort: ReasoningEffort,
): Record<string, unknown> {
  if (effort === 'auto') return {}
  const style = EFFORT_STYLE[origin] ?? 'reasoning_effort'
  if (style === 'none') return {}
  const value = effort === 'minimal' && NO_MINIMAL_ORIGINS.has(origin) ? 'low' : effort
  if (apiStyle === 'responses' || style === 'reasoning_object') return { reasoning: { effort: value } }
  return { reasoning_effort: value }
}

/** A 400 that names the reasoning/effort parameter (non-reasoning model or unsupported value). */
function rejectsEffort(e: unknown): boolean {
  return e instanceof APIError && e.status === 400 && /reasoning|effort/i.test(e.message)
}

/** Origins whose chat API wants `max_completion_tokens` (rejects `max_tokens` on reasoning models). */
export function chatTokenLimit(origin: string, limit: number) {
  return origin === 'https://api.openai.com' ? { max_completion_tokens: limit } : { max_tokens: limit }
}

/** Rejects as soon as `signal` aborts, even if `p` never settles (stalled body/stream). */
export function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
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

function classify(e: unknown, user: AbortSignal, deadline: AbortSignal): LlmError {
  if (e instanceof LlmError) return new LlmError(e.reason, e.httpStatus)
  if (user.aborted) return new LlmError('aborted')
  if (deadline.aborted || e instanceof APIConnectionTimeoutError) return new LlmError('timeout')
  if (e instanceof APIError) {
    const s = safeHttpStatus(e.status)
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
    return new LlmError(reason, s)
  }
  return new LlmError('network')
}

type Resolved = {
  readonly r: NonNullable<ReturnType<typeof activeLlm>>
  readonly origin: string
  readonly key: string | null
}

/** The use's effective record (or the default one) → what may be sent where, or why nothing may be sent. */
function resolveRecord(s: Settings, use: LlmUse | undefined): Resolved | LlmFailure {
  const r = use === undefined ? activeLlm(s) : llmForUse(s, use)
  if (!r || unsafeModelLabel(r.model, s)) return 'config'
  const origin = originOf(r.endpoint.baseUrl)
  if (origin === null || !isAllowedOrigin(origin, 'llm') || r.endpoint.baseUrl.startsWith('wss:')) return 'config'
  const issues = validateLlmRecord(r)
  if (issues.some((i) => !i.field.endsWith('.apiKey'))) return 'config'
  if (issues.length > 0) return 'noKey'
  const key = credentialFor(r.endpoint)
  // Keyless is allowed only for custom records (SPEC §8); validateLlmRecord already enforces it.
  if (key === null && r.presetId !== CUSTOM_PRESET_ID) return 'noKey'
  return { r, origin, key }
}

// The SDK joins Responses text before returning it, coercing arrays to strings. Inspect the
// wire types first so malformed replies cannot advance minutes or look like network failures.
const ChatReply = z.object({
  error: z.null().optional(),
  choices: z.array(
    z.object({
      finish_reason: z.unknown().optional(),
      error: z.unknown().optional(),
      message: z.object({
        content: z.string().nullish(),
        refusal: z.unknown().optional(),
        function_call: z.unknown().optional(),
        tool_calls: z.unknown().optional(),
      }),
    }),
  ),
})
const ResponseReply = z.object({
  error: z.null().optional(),
  status: z.unknown().optional(),
  incomplete_details: z.unknown().optional(),
  output: z
    .array(z.object({ type: z.string(), status: z.unknown().optional(), content: z.unknown().optional() }))
    .optional(),
  output_text: z.string().optional(),
})
const MessageParts = z.array(z.object({ type: z.string(), text: z.string().optional() }))

// Compatible Chat endpoints also use provider-specific markers for normal completion.
const UNFINISHED_CHAT = new Set([
  'length',
  'max_tokens',
  'max_output_tokens',
  'incomplete',
  'cancelled',
  'canceled',
  'failed',
  'aborted',
  'insufficient_system_resource',
  'model_context_window_exceeded',
  'pause_turn',
  'refusal',
  'safety',
  'recitation',
  'content_filter',
  'tool_calls',
  'function_call',
  'error',
])
function unfinishedChat(
  finish: unknown,
  message?: { refusal?: unknown; function_call?: unknown; tool_calls?: unknown },
) {
  const calls = message?.tool_calls
  return (
    !!message?.refusal ||
    message?.function_call != null ||
    (calls != null && (!Array.isArray(calls) || calls.length > 0)) ||
    (finish != null && (typeof finish !== 'string' || UNFINISHED_CHAT.has(finish.trim().toLowerCase())))
  )
}

const unfinished = (status: unknown) => status != null && status !== 'completed'

async function completionText(
  response: Response,
  style: LlmApiStyle,
  kind: LlmKind,
  report: (raw: unknown) => void,
  history = false,
): Promise<string> {
  // Read under send()'s deadline. A failed read is a transport error, not a bad reply.
  const body = await response.text()
  let json: unknown
  try {
    json = JSON.parse(body)
  } catch {
    throw new LlmError('invalid')
  }
  report(json)
  // A partial reply proves reachability, but must never retire speech from a summary or minutes job.
  const checked = (text: string, incomplete: boolean) => {
    if ((history && incomplete) || (kind === 'summary' && incomplete && text.trim())) throw new LlmError('invalid')
    return text
  }
  if (style === 'chat') {
    const reply = ChatReply.safeParse(json)
    if (!reply.success) throw new LlmError('invalid')
    const choice = reply.data.choices[0]
    if (!choice) return ''
    const { message, finish_reason: finish } = choice
    const incomplete = choice.error != null || unfinishedChat(finish, message)
    if (history && (finish !== 'stop' || reply.data.choices.length !== 1)) throw new LlmError('invalid')
    return checked(message.content ?? '', incomplete)
  }
  const reply = ResponseReply.safeParse(json)
  if (!reply.success) throw new LlmError('invalid')
  if (history && (reply.data.status !== 'completed' || reply.data.output?.some((item) => toolOutput(item.type))))
    throw new LlmError('invalid')
  let incomplete = unfinished(reply.data.status) || reply.data.incomplete_details != null
  // Compatible endpoints may return just the pre-joined string.
  if (!reply.data.output) {
    if (reply.data.output_text === undefined) throw new LlmError('invalid')
    return checked(reply.data.output_text, incomplete)
  }
  const texts: string[] = []
  for (const item of reply.data.output) {
    if (item.type !== 'message') continue
    incomplete ||= unfinished(item.status)
    const parts = MessageParts.safeParse(item.content)
    if (!parts.success) throw new LlmError('invalid')
    for (const part of parts.data) {
      if (part.type === 'refusal') incomplete = true
      if (part.type !== 'output_text') continue
      if (part.text === undefined) throw new LlmError('invalid')
      texts.push(part.text)
    }
  }
  return checked(texts.join(''), incomplete)
}

// Include cancellation events from compatible endpoints outside the SDK's event union.
const INTERRUPTED_EVENTS = new Set([
  'response.incomplete',
  'response.cancelled',
  'response.canceled',
  'response.refusal.delta',
  'response.refusal.done',
])

// Match both output item names and event families, including argument deltas without an item.
function toolOutput(type: string) {
  return type.endsWith('_call') || type.includes('_call_') || type.startsWith('mcp_') || type === 'tool_search_output'
}

const INTERRUPTED_STATUSES = new Set(['failed', 'incomplete', 'cancelled', 'canceled', 'aborted'])

function unfinishedOutput(item: OpenAI.Responses.ResponseOutputItem, final: boolean) {
  // No tools are enabled for these text-only requests.
  if (!item || typeof item !== 'object') return false
  if (typeof item.type === 'string' && toolOutput(item.type)) return true
  if (item.type === 'message' && item.content?.some((part) => part.type === 'refusal')) return true
  if (!('status' in item)) return false
  return final ? unfinished(item.status) : item.status != null && INTERRUPTED_STATUSES.has(item.status)
}

export async function consume<T>(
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

  // Keep proof of support only as long as the saved endpoint exists, without retaining credentials.
  const newMemory = () => ({ rejected: new Set<string>(), confirmed: new WeakMap<Endpoint, Set<string>>() })
  let effortMemory = newMemory()

  async function run(call: LlmCall, user: AbortSignal, onText: ((t: string) => void) | null): Promise<string> {
    const settings = getSettings()
    const { photo } = call
    if (
      photo !== undefined &&
      (call.kind !== 'action' ||
        call.use !== 'actions' ||
        call.singleAttempt !== 'history' ||
        onText !== null ||
        !validPhoto(photo))
    )
      throw new LlmError('invalid')
    const res = resolveRecord(settings, call.use)
    if (typeof res === 'string') throw new LlmError(res)
    const { r, origin, key } = res
    const rate = priceFor(settings, r)
    let amount: number | null = null
    let standardTier = true
    let awaitingTier = false
    function observeTier(raw: unknown, terminal = false) {
      if (raw && typeof raw === 'object' && 'service_tier' in raw) {
        const tier = raw.service_tier
        if (tier === 'auto') awaitingTier = true
        else if (tier === 'default' || tier === 'standard') {
          if (terminal) awaitingTier = false
        } else if (tier != null) standardTier = false
      }
    }
    const report = (raw: unknown) => {
      amount = estimateUsd(rate, r.apiStyle, raw)
    }
    const deadlineMs = opts.deadlineMs ?? (call.singleAttempt === 'recap' ? 90000 : LLM_DEADLINE_MS)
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
        fetch: call.authorizeFetch
          ? async (input, init) => {
              if (
                !(await abortable(call.authorizeFetch!(), signal)) ||
                signal.aborted ||
                init?.signal?.aborted ||
                (call.meetingValid && !call.meetingValid())
              )
                throw new LlmError('aborted')
              return (opts.fetch ?? globalThis.fetch)(input, init)
            }
          : call.meetingValid
            ? (input, init) => {
                if (!call.meetingValid?.()) throw new LlmError('aborted')
                return (opts.fetch ?? globalThis.fetch)(input, init)
              }
            : opts.fetch,
        defaultHeaders: key === null ? { Authorization: null } : undefined,
      })
      const reqOpts =
        call.singleAttempt || call.rejectRedirects
          ? { signal, fetchOptions: { redirect: 'error' as const } }
          : { signal }
      const effortKey = JSON.stringify([r.id, origin, r.model, r.reasoningEffort])
      const memory = effortMemory
      const summaryKey = r.apiStyle + effortKey
      const unconfirmed =
        call.singleAttempt === true &&
        !isReducedEffort(r.reasoningEffort) &&
        !memory.confirmed.get(r.endpoint)?.has(summaryKey)
      const effort =
        unconfirmed || memory.rejected.has(effortKey) ? {} : reasoningParams(origin, r.apiStyle, r.reasoningEffort)
      const sentEffort = Object.keys(effort).length > 0
      const send = async <T>(make: (extra: Record<string, unknown>) => Promise<T>): Promise<T> => {
        try {
          const reply = await abortable(make(effort), signal)
          // Only a nonempty automatic summary with the parameter can qualify it for End (§8).
          if (
            sentEffort &&
            !call.singleAttempt &&
            call.kind === 'summary' &&
            typeof reply === 'string' &&
            reply.trim()
          ) {
            const confirmed = memory.confirmed.get(r.endpoint) ?? new Set<string>()
            memory.confirmed.set(r.endpoint, confirmed.add(summaryKey))
          }
          return reply
        } catch (e) {
          if (!sentEffort || !rejectsEffort(e) || signal.aborted) throw e
          memory.rejected.add(effortKey)
          opts.onEffortUnsupported?.()
          if (typeof call.singleAttempt === 'string') call.onHistoryEffortRejected?.()
          if (call.singleAttempt) throw e
          return await abortable(make({}), signal)
        }
      }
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
          input:
            photo === undefined
              ? call.user
              : [
                  {
                    role: 'user' as const,
                    content: [
                      { type: 'input_text' as const, text: call.user },
                      { type: 'input_image' as const, image_url: photo, detail: 'auto' as const },
                    ],
                  },
                ],
          max_output_tokens: call.maxTokens,
          store: false,
          ...(text ? { text } : {}),
        }
        if (onText === null) {
          return await send(async (x) => {
            const response = await client.responses.create({ ...body, ...x, stream: false }, reqOpts).asResponse()
            return completionText(response, 'responses', call.kind, report, typeof call.singleAttempt === 'string')
          })
        }
        const stream = await send((x) => client.responses.create({ ...body, ...x, stream: true }, reqOpts))
        return await consume(
          stream,
          signal,
          (ev) => {
            amount = null
            if ('response' in ev) observeTier(ev.response, ev.type === 'response.completed')
            if (ev.type === 'response.output_text.delta') return ev.delta
            if (ev.type === 'error' || ev.type === 'response.failed') throw new LlmError('server')
            // Only terminal items have a final status. Added items can still be in progress.
            if (
              INTERRUPTED_EVENTS.has(ev.type) ||
              toolOutput(ev.type?.split('.')[1] ?? '') ||
              ((ev.type === 'response.content_part.added' || ev.type === 'response.content_part.done') &&
                ev.part?.type === 'refusal') ||
              (ev.type === 'response.output_item.added' && unfinishedOutput(ev.item, false)) ||
              (ev.type === 'response.output_item.done' && unfinishedOutput(ev.item, true))
            )
              throw new LlmError('invalid')
            if (ev.type === 'response.completed') {
              report(ev.response)
              const r = ev.response
              if (
                unfinished(r?.status) ||
                r?.incomplete_details != null ||
                r?.error != null ||
                r?.output?.some((item) => unfinishedOutput(item, true))
              )
                throw new LlmError('invalid')
            }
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
          {
            role: 'user' as const,
            content:
              photo === undefined
                ? call.user
                : [
                    { type: 'text' as const, text: call.user },
                    { type: 'image_url' as const, image_url: { url: photo, detail: 'auto' as const } },
                  ],
          },
        ],
        ...chatTokenLimit(origin, call.maxTokens),
        ...(response_format ? { response_format } : {}),
      }
      if (onText === null) {
        return await send(async (x) => {
          const response = await client.chat.completions.create({ ...body, ...x, stream: false }, reqOpts).asResponse()
          return completionText(response, 'chat', call.kind, report, typeof call.singleAttempt === 'string')
        })
      }
      const stream = await send((x) =>
        client.chat.completions.create(
          {
            ...body,
            ...x,
            stream: true,
            ...(rate &&
              call.receipt &&
              r.endpoint.baseUrl === officialBase && { stream_options: { include_usage: true } }),
          },
          reqOpts,
        ),
      )
      return await consume(
        stream,
        signal,
        (c) => {
          amount = null
          observeTier(c, c.usage != null)
          if (c.usage != null && (c.choices.length === 0 || c.choices[0]?.finish_reason === 'stop')) report(c)
          const choice = c.choices[0]
          if (
            choice &&
            (('error' in choice && choice.error != null) || unfinishedChat(choice.finish_reason, choice.delta))
          )
            throw new LlmError('invalid')
          return choice?.delta?.content ?? ''
        },
        onText,
      )
    } catch (e) {
      if (onText !== null) amount = null
      throw classify(e, user, dl.signal)
    } finally {
      timers.clearTimeout(timer)
      // Accounting cannot fail or delay a reply. An unsettled reservation remains visibly unpriced.
      if (((standardTier && !awaitingTier) || rate?.manual) && amount !== null && call.receipt?.settle)
        void call.receipt.settle(amount).catch(() => {})
    }
  }

  return {
    clearPrivateData() {
      // A late result can only update the old memory.
      effortMemory = newMemory()
    },
    preflight(use) {
      const res = resolveRecord(getSettings(), use)
      return typeof res === 'string' ? res : null
    },
    complete: (call, signal) => run(call, signal, null),
    stream: (call, signal, onText) => run(call, signal, onText),
  }
}
