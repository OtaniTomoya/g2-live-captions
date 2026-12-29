import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deleteRecord, type LlmRecord, newLlmRecord, parseSettings, putRecord, type Settings } from '../src/config'
import { cueWireSchema } from '../src/cues/prompts'
import { createLlmTransport, type LlmCall, LlmError, reasoningParams } from '../src/llm/client'
import { estimateUsd, priceFor } from '../src/llm/pricing'

const KEY = 'sk-test-xxxxxxxxxxxxxxxx'

function settingsWith(r: Partial<LlmRecord> & { presetId: string }, key = KEY): Settings {
  const base = newLlmRecord(r.presetId, 'r1')
  const baseUrl = r.endpoint?.baseUrl ?? base.endpoint.baseUrl
  const rec: LlmRecord = {
    ...base,
    model: 'test-model',
    ...r,
    endpoint: { baseUrl, apiKey: key, keyOrigin: key ? new URL(baseUrl).origin : '' },
  }
  return { ...parseSettings(''), llmProviders: [rec], activeLlmId: 'r1' }
}

interface Seen {
  url: string
  headers: Headers
  body: Record<string, unknown>
}

function fakeFetch(respond: (s: Seen) => Response | Promise<Response>) {
  const seen: Seen[] = []
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const s: Seen = {
      url: String(input instanceof Request ? input.url : input),
      headers: new Headers(init?.headers),
      body: init?.body ? JSON.parse(String(init.body)) : {},
    }
    seen.push(s)
    return respond(s)
  })
  return { fn: fn as unknown as typeof fetch, seen, calls: () => fn.mock.calls.length }
}

const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } })

const sse = (events: unknown[], done = true) =>
  new Response(`${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')}${done ? 'data: [DONE]\n\n' : ''}`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })

const chatOk = (content: string) =>
  json({
    id: 'x',
    object: 'chat.completion',
    created: 0,
    model: 'm',
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
  })

const chunk = (content: string) => ({
  id: 'x',
  object: 'chat.completion.chunk',
  created: 0,
  model: 'm',
  choices: [{ index: 0, delta: { content }, finish_reason: null }],
})

const cueCall: LlmCall = {
  kind: 'cue',
  system: 'sys JSON',
  user: 'usr',
  maxTokens: 120,
  schema: { name: 'cue', zod: cueWireSchema(['answer']) },
}
const textCall: LlmCall = { kind: 'action', system: 'sys', user: 'usr', maxTokens: 400 }

const never = () => new AbortController().signal

describe('LLM transport', () => {
  it('chat: sends model/messages/json_schema/max_completion_tokens to the record origin with its key', async () => {
    const f = fakeFetch(() => chatOk('{"cue":null}'))
    const t = createLlmTransport(() => settingsWith({ presetId: 'openai' }), { fetch: f.fn })
    expect(await t.complete(cueCall, never())).toBe('{"cue":null}')
    const s = f.seen[0]!
    expect(s.url).toBe('https://api.openai.com/v1/chat/completions')
    expect(s.headers.get('authorization')).toBe(`Bearer ${KEY}`)
    expect(s.body.model).toBe('test-model')
    expect(s.body.max_completion_tokens).toBe(120)
    expect(s.body.max_tokens).toBeUndefined()
    const rf = s.body.response_format as { type: string; json_schema: { strict: boolean; schema: unknown } }
    expect(rf.type).toBe('json_schema')
    expect(rf.json_schema.strict).toBe(true)
    expect(JSON.stringify(rf.json_schema.schema)).toContain('"enum":["answer"]')
    expect(s.body.messages).toEqual([
      { role: 'system', content: 'sys JSON' },
      { role: 'user', content: 'usr' },
    ])
  })

  it('json_object and prompt-only fallbacks; other origins get max_tokens', async () => {
    const f = fakeFetch(() => chatOk('{}'))
    let s = settingsWith({ presetId: 'groq' })
    const t = createLlmTransport(() => s, { fetch: f.fn })
    await t.complete(cueCall, never())
    expect(f.seen[0]!.url).toBe('https://api.groq.com/openai/v1/chat/completions')
    expect(f.seen[0]!.body.response_format).toEqual({ type: 'json_object' })
    expect(f.seen[0]!.body.max_tokens).toBe(120)
    s = settingsWith({ presetId: 'anthropic' })
    await t.complete(cueCall, never())
    expect(f.seen[1]!.body.response_format).toBeUndefined()
    await t.complete(textCall, never())
    expect(f.seen[2]!.body.response_format).toBeUndefined()
  })

  it('responses API: instructions/input/store:false/text.format/max_output_tokens', async () => {
    const f = fakeFetch(() =>
      json({
        id: 'r',
        object: 'response',
        created_at: 0,
        status: 'completed',
        model: 'm',
        output: [
          {
            type: 'message',
            id: 'm1',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: '{"cue":null}', annotations: [] }],
          },
        ],
      }),
    )
    const t = createLlmTransport(() => settingsWith({ presetId: 'openai', apiStyle: 'responses' }), { fetch: f.fn })
    expect(await t.complete(cueCall, never())).toBe('{"cue":null}')
    const s = f.seen[0]!
    expect(s.url).toBe('https://api.openai.com/v1/responses')
    expect(s.body).toMatchObject({ model: 'test-model', instructions: 'sys JSON', input: 'usr', store: false })
    expect(s.body.max_output_tokens).toBe(120)
    expect((s.body.text as { format: { type: string } }).format.type).toBe('json_schema')
  })

  it('streams chat deltas as accumulated text', async () => {
    const f = fakeFetch(() => sse([chunk('こん'), chunk('にちは')]))
    const t = createLlmTransport(() => settingsWith({ presetId: 'openai' }), { fetch: f.fn })
    const seen: string[] = []
    expect(await t.stream(textCall, never(), (x) => seen.push(x))).toBe('こんにちは')
    expect(seen).toEqual(['こん', 'こんにちは'])
    expect(f.seen[0]!.body.stream).toBe(true)
  })

  it('streams responses output_text deltas', async () => {
    const f = fakeFetch(() =>
      sse(
        [
          { type: 'response.output_text.delta', delta: 'A', item_id: 'i', output_index: 0, content_index: 0 },
          { type: 'response.output_text.delta', delta: 'B', item_id: 'i', output_index: 0, content_index: 0 },
        ],
        false,
      ),
    )
    const t = createLlmTransport(() => settingsWith({ presetId: 'openai', apiStyle: 'responses' }), { fetch: f.fn })
    expect(await t.stream(textCall, never(), () => {})).toBe('AB')
  })

  it.each([
    ...['length', ' MAX_TOKENS ', 'content_filter', 'tool_calls', 'error', 'insufficient_system_resource'].map(
      (finish_reason) => ({ choices: [{ finish_reason, delta: {} }] }),
    ),
    { choices: [{ error: { message: 'private' } }] },
    { choices: [{ delta: { refusal: 'private' }, finish_reason: 'stop' }] },
    { choices: [{ delta: { function_call: {} } }] },
    { choices: [{ delta: { tool_calls: [{}] } }] },
    { type: 'response.output_item.added', item: { type: 'function_call', status: 'in_progress' } },
    { type: 'response.output_item.added', item: { type: 'custom_tool_call' } },
    {
      type: 'response.output_item.added',
      item: { type: 'message', status: 'in_progress', content: [{ type: 'refusal' }] },
    },
    { type: 'response.completed', response: { output: [{ type: 'mcp_approval_request' }] } },
    { type: 'response.output_item.added', item: { type: 'message', status: 'incomplete' } },
    { type: 'response.output_item.added', item: { type: 'mcp_call' } },
    { type: 'response.output_item.done', item: { type: 'web_search_call' } },
    { type: 'response.output_item.done', item: { type: 'reasoning', status: 'incomplete' } },
    ...['failed', 'cancelled', 'canceled', 'aborted'].map((status) => ({
      type: 'response.output_item.added',
      item: { type: 'message', status },
    })),
    { type: 'response.mcp_call.failed' },
    { type: 'response.mcp_call_arguments.delta', delta: 'private' },
    { type: 'response.web_search_call.in_progress' },
    { type: 'response.file_search_call.searching' },
    { type: 'response.code_interpreter_call_code.delta' },
    { type: 'response.image_generation_call.partial_image' },
    { type: 'response.shell_call_command.added' },
    { type: 'response.mcp_list_tools.failed' },
    { type: 'response.output_item.added', item: { type: 'mcp_list_tools' } },
    { type: 'response.output_item.done', item: { type: 'tool_search_output', status: 'completed', tools: [] } },
    { type: 'response.incomplete' },
    { type: 'response.content_part.added', part: { type: 'refusal' } },
    { type: 'response.output_item.done', item: { type: 'function_call' } },
    { type: 'response.completed', response: { output: [{ type: 'custom_tool_call' }] } },
    { type: 'response.function_call_arguments.delta', delta: 'private' },
    { type: 'response.custom_tool_call_input.done', input: 'private' },
    { type: 'response.function_call_arguments.done', arguments: 'private' },
    { type: 'response.custom_tool_call_input.delta', delta: 'private' },
    { type: 'response.canceled' },
    { choices: [{ finish_reason: 'cancelled' }] },
    { choices: [{ finish_reason: 'canceled' }] },
    { choices: [{ finish_reason: 'failed' }] },
    { type: 'response.cancelled' },
    { type: 'response.completed', response: { status: 'incomplete' } },
    { type: 'response.completed', response: { incomplete_details: { reason: 'private' } } },
    { type: 'response.completed', response: { error: { message: 'private' } } },
    { type: 'response.completed', response: { output: [{ type: 'message', status: 'incomplete' }] } },
    { type: 'response.completed', response: { output: [{ type: 'message', content: [{ type: 'refusal' }] }] } },
    { type: 'response.output_item.done', item: { type: 'message', status: 'incomplete' } },
    { type: 'response.output_item.done', item: { type: 'message', content: [{ type: 'refusal' }] } },
    { type: 'response.content_part.done', part: { type: 'refusal' } },
    { type: 'response.refusal.delta', delta: 'private' },
    { type: 'response.refusal.done', refusal: 'private' },
  ])('rejects explicit stream failures even after text (%j)', async (end) => {
    const apiStyle = 'type' in end ? 'responses' : 'chat'
    const part = apiStyle === 'chat' ? chunk('途中') : { type: 'response.output_text.delta', delta: '途中' }
    const f = fakeFetch(() => sse([part, end, part]))
    const t = createLlmTransport(() => settingsWith({ presetId: 'openai', apiStyle }), { fetch: f.fn })
    const seen: string[] = []
    const failure = await t.stream(textCall, never(), (x) => seen.push(x)).catch((e: unknown) => e)
    expect(failure).toMatchObject({ reason: 'invalid' })
    expect(JSON.stringify(failure)).not.toMatch(/途中|private/)
    expect(seen).toEqual(['途中'])
    expect(f.calls()).toBe(1)
  })

  it.each(['chat', 'responses'] as const)('accepts %s progress and valid terminal metadata', async (apiStyle) => {
    const f = fakeFetch(() =>
      sse(
        apiStyle === 'chat'
          ? [
              chunk('A'),
              { choices: [{ delta: { content: 'B', tool_calls: [] }, finish_reason: 'eos' }] },
              { choices: [] },
            ]
          : [
              { type: 'response.output_item.added', item: { type: 'reasoning', status: 'in_progress' } },
              { type: 'response.output_item.done', item: { type: 'provider_metadata' } },
              { type: 'response.in_progress', response: { status: 'in_progress' } },
              { type: 'response.output_item.added', item: { type: 'message', status: 'in_progress' } },
              { type: 'response.output_text.delta', delta: 'AB' },
              { type: 'response.output_item.done', item: { type: 'message', status: 'completed' } },
              { type: 'response.completed', response: { status: 'completed', incomplete_details: null } },
            ],
      ),
    )
    const t = createLlmTransport(() => settingsWith({ presetId: 'openai', apiStyle }), { fetch: f.fn })
    expect(await t.stream(textCall, never(), () => {})).toBe('AB')
  })

  it('handles omitted optional stream items and null placeholders from compatible providers', async () => {
    const f = fakeFetch(() =>
      sse([
        { type: 'response.output_item.added' },
        { type: 'response.output_text.delta', delta: '訳' },
        { type: 'response.output_item.done', item: {} },
        { type: 'response.completed', response: { output: [null], status: 'completed' } },
      ]),
    )
    const t = createLlmTransport(() => settingsWith({ presetId: 'openai', apiStyle: 'responses' }), { fetch: f.fn })
    expect(await t.stream(textCall, never(), () => {})).toBe('訳')
  })

  it('no key / non-whitelisted origin: nothing is sent', async () => {
    const f = fakeFetch(() => chatOk('x'))
    let s = settingsWith({ presetId: 'openai' }, '')
    const t = createLlmTransport(() => s, { fetch: f.fn })
    expect(t.preflight()).toBe('noKey')
    await expect(t.complete(textCall, never())).rejects.toMatchObject({ reason: 'noKey' })
    s = settingsWith({ presetId: 'custom', endpoint: { baseUrl: 'https://evil.example.com/v1' } as never })
    expect(t.preflight()).toBe('config')
    await expect(t.complete(textCall, never())).rejects.toMatchObject({ reason: 'config' })
    s = { ...s, activeLlmId: null }
    expect(t.preflight()).toBe('config')
    expect(f.calls()).toBe(0)
  })

  it('key bound to another origin is never sent', async () => {
    const f = fakeFetch(() => chatOk('x'))
    const s0 = settingsWith({ presetId: 'openai' })
    const r = s0.llmProviders[0]!
    const s = { ...s0, llmProviders: [{ ...r, endpoint: { ...r.endpoint, keyOrigin: 'https://api.groq.com' } }] }
    const t = createLlmTransport(() => s, { fetch: f.fn })
    expect(t.preflight()).toBe('noKey')
    expect(f.calls()).toBe(0)
  })

  it('keyless custom record on a whitelisted origin sends no Authorization header', async () => {
    const f = fakeFetch(() => chatOk('ok'))
    const s = settingsWith({ presetId: 'custom', endpoint: { baseUrl: 'https://api.together.xyz/v1' } as never }, '')
    const t = createLlmTransport(() => s, { fetch: f.fn })
    expect(t.preflight()).toBeNull()
    expect(await t.complete(textCall, never())).toBe('ok')
    expect(f.seen[0]!.headers.has('authorization')).toBe(false)
  })

  it('maps HTTP errors without passing through provider text', async () => {
    const f = fakeFetch(() => json({ error: { message: `Incorrect API key provided: ${KEY}` } }, 401))
    const t = createLlmTransport(() => settingsWith({ presetId: 'openai' }), { fetch: f.fn })
    const e = (await t.complete(textCall, never()).catch((x) => x)) as LlmError
    expect(e).toBeInstanceOf(LlmError)
    expect(e.reason).toBe('auth')
    expect(e.message).toBe('auth HTTP 401')
    expect(e.message).not.toContain(KEY)
    expect(f.calls()).toBe(1)
    for (const [status, reason] of [
      [404, 'notFound'],
      [429, 'rateLimit'],
      [400, 'badRequest'],
      [503, 'server'],
    ] as const) {
      const g = fakeFetch(() => json({ error: { message: 'x' } }, status))
      const u = createLlmTransport(() => settingsWith({ presetId: 'openai' }), { fetch: g.fn })
      await expect(u.complete(textCall, never())).rejects.toMatchObject({ reason })
      expect(g.calls()).toBe(1)
    }
  })

  it.each(['chat', 'responses'] as const)(
    'drops echoed prompts and short credentials from %s diagnostics',
    async (apiStyle) => {
      const echo = '架空の予定は火曜日です'
      const f = fakeFetch(() => json({ error: { message: `${echo} q7! https://example.invalid/private` } }, 400))
      const t = createLlmTransport(() => settingsWith({ presetId: 'openai', apiStyle }, 'q7!'), { fetch: f.fn })
      const error = await t.complete({ ...textCall, user: echo }, never()).catch((e: unknown) => e)
      expect(error).toMatchObject({ reason: 'badRequest', httpStatus: 400, message: 'badRequest HTTP 400' })
      expect(error).not.toHaveProperty('cause')
      expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toMatch(/架空の予定|q7!|example\.invalid/)
      expect(f.calls()).toBe(1)
    },
  )

  it('never exposes stream callback errors through the transport', async () => {
    const f = fakeFetch(() => sse([chunk('ok')]))
    const t = createLlmTransport(() => settingsWith({ presetId: 'openai' }), { fetch: f.fn })
    await expect(
      t.stream(textCall, never(), () => {
        throw new Error('private stream detail')
      }),
    ).rejects.toMatchObject({ reason: 'network', message: 'network' })
  })

  it('drops invalid status numbers from the error and its message', () => {
    for (const status of [Number.NaN, 99, 400.5, 600, Number.POSITIVE_INFINITY]) {
      const error = new LlmError('network', status)
      expect(error.httpStatus).toBeUndefined()
      expect(error.message).toBe('network')
    }
  })

  it.each(['chat', 'responses'] as const)('keeps %s stream errors out of text and diagnostics', async (apiStyle) => {
    const error = { message: 'private stream echo' }
    const event = apiStyle === 'chat' ? { error } : { type: 'response.failed', response: { error } }
    const f = fakeFetch(() => sse([event]))
    const t = createLlmTransport(() => settingsWith({ presetId: 'openai', apiStyle }), { fetch: f.fn })
    const onText = vi.fn()
    const logger = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const failure = await t.stream(textCall, never(), onText).catch((e: unknown) => e)
      expect(failure).toBeInstanceOf(LlmError)
      expect(failure).not.toHaveProperty('cause')
      expect(JSON.stringify(failure, Object.getOwnPropertyNames(failure))).not.toContain(error.message)
      expect(onText).not.toHaveBeenCalled()
      expect(logger).not.toHaveBeenCalled()
    } finally {
      logger.mockRestore()
    }
  })

  it('network failure (e.g. CORS) → network', async () => {
    const f = fakeFetch(() => {
      throw new TypeError('Failed to fetch')
    })
    const t = createLlmTransport(() => settingsWith({ presetId: 'openai' }), { fetch: f.fn })
    await expect(t.complete(textCall, never())).rejects.toMatchObject({ reason: 'network' })
    expect(f.calls()).toBe(1)
  })

  it.each(['chat', 'responses'] as const)(
    '%s: a broken body stream is a network error, not a malformed AI reply',
    async (apiStyle) => {
      const f = fakeFetch(
        () =>
          new Response(
            new ReadableStream({
              start(c) {
                c.error(new TypeError('private network detail'))
              },
            }),
            { headers: { 'content-type': 'application/json' } },
          ),
      )
      const t = createLlmTransport(() => settingsWith({ presetId: 'openai', apiStyle }), { fetch: f.fn })
      await expect(t.complete(textCall, never())).rejects.toMatchObject({ reason: 'network', message: 'network' })
      expect(f.calls()).toBe(1)
    },
  )

  it.each([
    ['chat', { choices: [] }, ''],
    ['chat', { choices: [{ message: { content: null } }] }, ''],
    ['responses', { object: 'response', status: 'incomplete', output: [{ type: 'reasoning' }] }, ''],
    [
      'responses',
      {
        object: 'response',
        status: 'incomplete',
        output: [{ type: 'message', content: [{ type: 'output_text', text: '途中' }] }],
      },
      '途中',
    ],
  ] as const)('%s: allows empty or partial replies without coercion (%j)', async (apiStyle, reply, expected) => {
    const t = createLlmTransport(() => settingsWith({ presetId: 'openai', apiStyle }), {
      fetch: fakeFetch(() => json(reply)).fn,
    })
    await expect(t.complete(textCall, never())).resolves.toBe(expected)
  })

  it.each([
    ['chat', { choices: [{ finish_reason: 'length', message: { content: 'private speech' } }] }],
    ['chat', { choices: [{ finish_reason: 'max_tokens', message: { content: 'private speech' } }] }],
    ['chat', { choices: [{ finish_reason: 'max_output_tokens', message: { content: 'private speech' } }] }],
    ['chat', { choices: [{ finish_reason: 'error', message: { content: 'private speech' } }] }],
    ['chat', { choices: [{ finish_reason: 'function_call', message: { content: 'private speech' } }] }],
    ['chat', { choices: [{ finish_reason: 'content_filter', message: { content: 'private speech' } }] }],
    ['chat', { choices: [{ finish_reason: 'incomplete', message: { content: 'private speech' } }] }],
    ['chat', { choices: [{ finish_reason: 'tool_calls', message: { content: 'private speech' } }] }],
    ['chat', { choices: [{ error: { message: 'private' }, message: { content: 'private speech' } }] }],
    ['chat', { choices: [{ message: { tool_calls: [{}], content: 'private speech' } }] }],
    ['chat', { choices: [{ message: { function_call: {}, content: 'private speech' } }] }],
    ['chat', { choices: [{ message: { refusal: 'blocked', content: 'private speech' } }] }],
    ['chat', { choices: [{ finish_reason: 'insufficient_system_resource', message: { content: 'private speech' } }] }],
    ['chat', { choices: [{ finish_reason: 'aborted', message: { content: 'private speech' } }] }],
    ['chat', { choices: [{ finish_reason: 'SAFETY', message: { content: 'private speech' } }] }],
    ['chat', { choices: [{ finish_reason: 'recitation', message: { content: 'private speech' } }] }],
    ['chat', { choices: [{ finish_reason: 'pause_turn', message: { content: 'private speech' } }] }],
    ['chat', { choices: [{ finish_reason: 'refusal', message: { content: 'private speech' } }] }],
    ['chat', { choices: [{ message: { content: 'private speech', refusal: { text: 'blocked' } } }] }],
    ['chat', { choices: [{ message: { content: 'private speech', tool_calls: {} } }] }],
    ['chat', { choices: [{ finish_reason: {}, message: { content: 'private speech' } }] }],
    ['responses', { status: 0, output_text: 'private speech' }],
    ['responses', { status: 'cancelled', output_text: 'private speech' }],
    ['chat', { choices: [{ finish_reason: 'model_context_window_exceeded', message: { content: 'private speech' } }] }],
    [
      'responses',
      {
        status: 'completed',
        output: [
          {
            type: 'message',
            content: [
              { type: 'output_text', text: 'private speech' },
              { type: 'refusal', refusal: 'blocked' },
            ],
          },
        ],
      },
    ],
    ['responses', { status: 'failed', output_text: 'private speech' }],
    ['responses', { status: 'incomplete', output_text: 'private speech' }],
    ['responses', { incomplete_details: { reason: 'max_output_tokens' }, output_text: 'private speech' }],
    [
      'responses',
      {
        status: 'completed',
        output: [
          { type: 'message', status: 'completed', content: [{ type: 'output_text', text: 'private speech' }] },
          { type: 'message', status: 'incomplete', content: [] },
        ],
      },
    ],
  ] as const)('%s: reject incomplete summary text, preserve connection probes (%j)', async (apiStyle, reply) => {
    const f = fakeFetch(() => json(reply))
    const t = createLlmTransport(() => settingsWith({ presetId: 'openai', apiStyle }), { fetch: f.fn })
    await expect(t.complete({ ...textCall, kind: 'summary' }, never())).rejects.toMatchObject({
      reason: 'invalid',
      message: 'invalid',
    })
    expect(f.calls()).toBe(1)
    await expect(t.complete(textCall, never())).resolves.toBe('private speech')
    await expect(t.complete(cueCall, never())).resolves.toBe('private speech')
  })

  it.each([
    ['chat', { choices: [{ message: { content: 'OK' } }] }],
    [
      'chat',
      { choices: [{ error: null, message: { content: 'OK', tool_calls: [], refusal: null, function_call: null } }] },
    ],
    ['chat', { choices: [{ finish_reason: null, message: { content: 'OK' } }] }],
    ['chat', { choices: [{ finish_reason: 'eos_token', message: { content: 'OK' } }] }],
    [
      'chat',
      {
        choices: [
          { finish_reason: 'stop', message: { content: 'OK' } },
          { finish_reason: 'length', message: { content: 'skip' } },
        ],
      },
    ],
    ['responses', { output_text: 'OK' }],
    [
      'responses',
      {
        status: 'completed',
        incomplete_details: null,
        output: [{ type: 'message', status: 'completed', content: [{ type: 'output_text', text: 'OK' }] }],
      },
    ],
  ] as const)('%s: compatible, complete summary reply (%j)', async (apiStyle, reply) => {
    const t = createLlmTransport(() => settingsWith({ presetId: 'openai', apiStyle }), {
      fetch: fakeFetch(() => json(reply)).fn,
    })
    await expect(t.complete({ ...textCall, kind: 'summary' }, never())).resolves.toBe('OK')
  })

  it('responses: joins text around reasoning and refusal items, also accepts compatible text-only replies', async () => {
    const f = fakeFetch(() =>
      json({
        object: 'response',
        output: [
          { type: 'reasoning', summary: [] },
          {
            type: 'message',
            content: [
              { type: 'output_text', text: '前' },
              { type: 'refusal', refusal: '非表示' },
            ],
          },
          { type: 'message', content: [{ type: 'output_text', text: '後' }] },
        ],
      }),
    )
    const settings = () => settingsWith({ presetId: 'openai', apiStyle: 'responses' })
    expect(await createLlmTransport(settings, { fetch: f.fn }).complete(textCall, never())).toBe('前後')
    const other = fakeFetch(() => json({ output_text: '要点' }))
    expect(await createLlmTransport(settings, { fetch: other.fn }).complete(textCall, never())).toBe('要点')
  })

  it('user abort → aborted', async () => {
    const f = fakeFetch(() => new Promise<Response>(() => {}))
    const t = createLlmTransport(() => settingsWith({ presetId: 'openai' }), { fetch: f.fn })
    const ac = new AbortController()
    const p = t.complete(textCall, ac.signal)
    ac.abort()
    await expect(p).rejects.toMatchObject({ reason: 'aborted' })
  })
})

describe('LLM deadline (A8)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  const stalledBody = () =>
    new Response(new ReadableStream({ start() {} }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })

  it.each(['chat', 'responses'] as const)(
    '%s: abort during response body cancels the fetch and reports aborted',
    async (apiStyle) => {
      let seen: AbortSignal | null = null
      const ac = new AbortController()
      const t = createLlmTransport(() => settingsWith({ presetId: 'openai', apiStyle }), {
        fetch: async (_input, init) => {
          seen = init?.signal ?? null
          return stalledBody()
        },
      })
      const p = t.complete(textCall, ac.signal).catch((e) => e)
      await vi.advanceTimersByTimeAsync(1)
      ac.abort()
      expect(await p).toMatchObject({ reason: 'aborted' })
      expect(seen).toMatchObject({ aborted: true })
    },
  )

  it('body stalls after headers → timeout at 30 s', async () => {
    const f = fakeFetch(() => stalledBody())
    const t = createLlmTransport(() => settingsWith({ presetId: 'openai' }), { fetch: f.fn })
    const p = t.complete(cueCall, never()).catch((e) => e)
    await vi.advanceTimersByTimeAsync(29_000)
    let settled = false
    void p.then(() => {
      settled = true
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1_100)
    expect(((await p) as LlmError).reason).toBe('timeout')
  })

  it('responses error event mid-stream → server error and the HTTP stream is closed', async () => {
    const enc = new TextEncoder()
    let cancelled = false
    let fetchSignal: AbortSignal | undefined
    const ev = (o: unknown) => enc.encode(`data: ${JSON.stringify(o)}\n\n`)
    const fn = (async (_i: RequestInfo | URL, init?: RequestInit) => {
      fetchSignal = init?.signal ?? undefined
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(
              ev({ type: 'response.output_text.delta', delta: 'A', item_id: 'i', output_index: 0, content_index: 0 }),
            )
            c.enqueue(ev({ type: 'response.failed', response: { id: 'r', status: 'failed' } }))
          },
          cancel() {
            cancelled = true
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      )
    }) as unknown as typeof fetch
    const t = createLlmTransport(() => settingsWith({ presetId: 'openai', apiStyle: 'responses' }), { fetch: fn })
    const e = (await t.stream(textCall, never(), () => {}).catch((x) => x)) as LlmError
    expect(e.reason).toBe('server')
    await vi.advanceTimersByTimeAsync(0)
    expect(cancelled || fetchSignal?.aborted).toBe(true)
  })

  it('stream stalls mid-way → timeout (deadline covers stream consumption)', async () => {
    const enc = new TextEncoder()
    const f = fakeFetch(
      () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(enc.encode(`data: ${JSON.stringify(chunk('途中'))}\n\n`))
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
    )
    const t = createLlmTransport(() => settingsWith({ presetId: 'openai' }), { fetch: f.fn })
    const seen: string[] = []
    const p = t.stream(textCall, never(), (x) => seen.push(x)).catch((e) => e)
    await vi.advanceTimersByTimeAsync(31_000)
    expect(((await p) as LlmError).reason).toBe('timeout')
    expect(seen).toEqual(['途中'])
  })
})

describe('考える量 / reasoning effort (SPEC §8)', () => {
  it('maps the effort per provider origin and API style; auto and Anthropic send nothing', () => {
    expect(reasoningParams('https://api.openai.com', 'chat', 'minimal')).toEqual({ reasoning_effort: 'minimal' })
    expect(reasoningParams('https://api.openai.com', 'responses', 'high')).toEqual({ reasoning: { effort: 'high' } })
    expect(reasoningParams('https://generativelanguage.googleapis.com', 'chat', 'minimal')).toEqual({
      reasoning_effort: 'minimal',
    })
    expect(reasoningParams('https://openrouter.ai', 'chat', 'medium')).toEqual({ reasoning: { effort: 'medium' } })
    expect(reasoningParams('https://api.deepseek.com', 'chat', 'minimal')).toEqual({ reasoning_effort: 'minimal' })
    for (const o of [
      'https://api.x.ai',
      'https://api.groq.com',
      'https://api.together.xyz',
      'https://api.fireworks.ai',
    ]) {
      expect(reasoningParams(o, 'chat', 'minimal')).toEqual({ reasoning_effort: 'low' })
      expect(reasoningParams(o, 'chat', 'high')).toEqual({ reasoning_effort: 'high' })
    }
    expect(reasoningParams('https://api.anthropic.com', 'chat', 'high')).toEqual({})
    expect(reasoningParams('https://api.openai.com', 'chat', 'auto')).toEqual({})
  })

  it('new records default to 最小: the request carries it; auto sends no effort field', async () => {
    const f = fakeFetch(() => chatOk('ok'))
    await createLlmTransport(() => settingsWith({ presetId: 'openai' }), { fetch: f.fn }).complete(textCall, never())
    expect(f.seen[0]?.body.reasoning_effort).toBe('minimal')
    await createLlmTransport(() => settingsWith({ presetId: 'openrouter', reasoningEffort: 'low' }), {
      fetch: f.fn,
    }).complete(textCall, never())
    expect(f.seen[1]?.body.reasoning).toEqual({ effort: 'low' })
    expect(f.seen[1]?.body.reasoning_effort).toBeUndefined()
    await createLlmTransport(() => settingsWith({ presetId: 'openai', reasoningEffort: 'auto' }), {
      fetch: f.fn,
    }).complete(textCall, never())
    expect(f.seen[2]?.body).not.toHaveProperty('reasoning_effort')
    expect(f.seen[2]?.body).not.toHaveProperty('reasoning')
  })

  const summary = { ...textCall, kind: 'summary', use: 'summary' } as const
  const end = { ...summary, singleAttempt: true }

  it.each(['chat', 'responses'] as const)(
    'M9: %s End uses medium only after a summary has returned text with it and never resends speech',
    async (apiStyle) => {
      const key = apiStyle === 'chat' ? 'reasoning_effort' : 'reasoning'
      const settings = settingsWith({ presetId: 'openai', apiStyle })
      let reject = true
      const f = fakeFetch(({ body }) => {
        if (reject && key in body) return json({ error: { message: 'Unsupported reasoning effort' } }, 400)
        return apiStyle === 'chat' ? chatOk('ok') : json({ output_text: 'ok' })
      })
      const t = createLlmTransport(() => settings, { fetch: f.fn })
      expect(await t.complete(end, never())).toBe('ok')
      expect(f.calls()).toBe(1)
      expect(f.fn).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ redirect: 'error' }))
      expect(f.seen[0]?.body).not.toHaveProperty(key)
      reject = false
      await t.complete(summary, never())
      await t.complete(end, never())
      expect(f.seen[1]?.body[key]).toEqual(apiStyle === 'chat' ? 'medium' : { effort: 'medium' })
      expect(f.seen[2]?.body[key]).toEqual(f.seen[1]?.body[key])
      reject = true
      await expect(t.complete(end, never())).rejects.toMatchObject({ reason: 'badRequest' })
      expect(f.calls()).toBe(4)
      expect(await t.complete(end, never())).toBe('ok')
      expect(f.calls()).toBe(5)
      expect(f.seen[4]?.body).not.toHaveProperty(key)
    },
  )

  it('M9: empty text, an unconfirmed model, style or endpoint, and deletion leave End on automatic', async () => {
    const base = settingsWith({ presetId: 'openai' })
    const record = base.llmProviders[0]!
    let s = base
    let reply = '  '
    const f = fakeFetch(({ url }) => (url.endsWith('/responses') ? json({ output_text: reply }) : chatOk(reply)))
    const t = createLlmTransport(() => s, { fetch: f.fn })
    const automatic = async () => {
      await t.complete(end, never())
      expect(f.seen.at(-1)?.body).not.toHaveProperty('reasoning_effort')
      expect(f.seen.at(-1)?.body).not.toHaveProperty('reasoning')
    }
    await t.complete(summary, never())
    reply = 'ok'
    await automatic()
    await t.complete(summary, never())
    for (const patch of [
      { model: 'other' },
      { apiStyle: 'responses' as const },
      { endpoint: { ...record.endpoint, baseUrl: `${record.endpoint.baseUrl}/other` } },
    ]) {
      s = { ...base, llmProviders: [{ ...record, ...patch }] }
      await automatic()
    }
    s = { ...base, llmUse: { ...base.llmUse, summary: { ...base.llmUse.summary, effort: 'high' } } }
    await automatic()
    s = base
    await t.complete(end, never())
    expect(f.seen.at(-1)?.body.reasoning_effort).toBe('medium')
    t.clearPrivateData?.()
    await automatic()
  })

  it.each(['chat', 'responses'] as const)(
    'M9: %s End tries a reduced effort once and honors a rejection',
    async (apiStyle) => {
      const base = settingsWith({ presetId: 'openai', apiStyle })
      const settings = {
        ...base,
        llmUse: { ...base.llmUse, summary: { ...base.llmUse.summary, effort: 'low' as const } },
      }
      const sent = fakeFetch(({ body }) => {
        if ('reasoning' in body || 'reasoning_effort' in body)
          return json({ error: { message: 'reasoning effort unsupported' } }, 400)
        return apiStyle === 'chat' ? chatOk('ok') : json({ output_text: 'ok' })
      })
      const t = createLlmTransport(() => settings, { fetch: sent.fn })
      await expect(t.complete(end, never())).rejects.toMatchObject({ reason: 'badRequest', httpStatus: 400 })
      expect(sent.calls()).toBe(1)
      expect(sent.seen[0]?.body).toMatchObject(
        apiStyle === 'chat' ? { reasoning_effort: 'low' } : { reasoning: { effort: 'low' } },
      )
      // A different End job in this launch now omits the rejected parameter.
      expect(await t.complete({ ...end, user: '別の会話' }, never())).toBe('ok')
      expect(sent.calls()).toBe(2)
      expect(sent.seen[1]?.body).not.toHaveProperty('reasoning')
      expect(sent.seen[1]?.body).not.toHaveProperty('reasoning_effort')
      expect(settings.llmUse.summary.effort).toBe('low')
    },
  )

  it('M9: a late summary cannot re-enable effort after deletion or override a rejection', async () => {
    const settings = settingsWith({ presetId: 'openai' })
    for (const after of ['delete', 'reject']) {
      let resolve!: (r: Response) => void
      const promise = new Promise<Response>((done) => {
        resolve = done
      })
      let first = true
      const f = fakeFetch(({ body }) => {
        if (first) {
          first = false
          return promise
        }
        return 'reasoning_effort' in body
          ? json({ error: { message: 'Unsupported reasoning effort' } }, 400)
          : chatOk('ok')
      })
      const t = createLlmTransport(() => settings, { fetch: f.fn })
      const slow = t.complete(summary, never())
      await vi.waitFor(() => expect(f.calls()).toBe(1))
      if (after === 'delete') t.clearPrivateData?.()
      else await t.complete(summary, never())
      resolve(chatOk('ok'))
      await slow
      expect(await t.complete(end, never())).toBe('ok')
      expect(f.seen.at(-1)?.body).not.toHaveProperty('reasoning_effort')
      expect(f.calls()).toBe(after === 'delete' ? 2 : 4)
    }
  })

  it('a 400 naming the effort param → one retry without it, remembered for the record; other 400s are not retried', async () => {
    const reject = () =>
      json({ error: { message: "Unsupported parameter: 'reasoning_effort' is not supported with this model." } }, 400)
    const f = fakeFetch((req) => ('reasoning_effort' in req.body ? reject() : chatOk('ok')))
    const dropped = vi.fn()
    const t = createLlmTransport(() => settingsWith({ presetId: 'openai' }), {
      fetch: f.fn,
      onEffortUnsupported: dropped,
    })
    expect(await t.complete(textCall, never())).toBe('ok')
    expect(f.calls()).toBe(2)
    expect(f.seen[1]?.body).not.toHaveProperty('reasoning_effort')
    expect(dropped).toHaveBeenCalledTimes(1)
    t.clearPrivateData?.()
    await t.complete(textCall, never())
    expect(f.seen[2]?.body).toHaveProperty('reasoning_effort')
    expect(dropped).toHaveBeenCalledTimes(2)
    // Streams too, and no longer sent at all for this record.
    let got = ''
    const g = fakeFetch((req) => ('reasoning_effort' in req.body ? reject() : sse([chunk('a'), chunk('b')])))
    const u = createLlmTransport(() => settingsWith({ presetId: 'openai' }), { fetch: g.fn })
    expect(await u.stream({ ...textCall, rejectRedirects: true }, never(), (x) => (got = x))).toBe('ab')
    for (const n of [1, 2])
      expect(g.fn).toHaveBeenNthCalledWith(n, expect.anything(), expect.objectContaining({ redirect: 'error' }))
    expect(g.calls()).toBe(2)
    await u.complete(textCall, never()).catch(() => {})
    expect(g.calls()).toBe(3)
    expect(g.seen[2]?.body).not.toHaveProperty('reasoning_effort')
    expect(got).toBe('ab')
    // A 400 about something else is not retried.
    const h = fakeFetch(() => json({ error: { message: 'max_tokens is too large' } }, 400))
    const w = createLlmTransport(() => settingsWith({ presetId: 'openai' }), { fetch: h.fn })
    await expect(w.complete(textCall, never())).rejects.toMatchObject({ reason: 'badRequest' })
    expect(h.calls()).toBe(1)
    // A rejection that persists without the param fails after exactly one retry (no loop).
    const k = fakeFetch(() => reject())
    const x = createLlmTransport(() => settingsWith({ presetId: 'openai' }), { fetch: k.fn })
    await expect(x.complete(textCall, never())).rejects.toMatchObject({ reason: 'badRequest' })
    expect(k.calls()).toBe(2)
  })
})

describe('AI per use (SPEC §8.1)', () => {
  const KEY2 = 'sk-other-yyyyyyyyyyyyyyyy'
  function twoRecords(patch: Partial<Settings['llmUse']> = {}, key2 = KEY2): Settings {
    const s = settingsWith({ presetId: 'openai' })
    const base = newLlmRecord('openrouter', 'r2')
    const r2: LlmRecord = {
      ...base,
      model: 'router-model',
      endpoint: { ...base.endpoint, apiKey: key2, keyOrigin: key2 ? new URL(base.endpoint.baseUrl).origin : '' },
    }
    return { ...s, llmProviders: [...s.llmProviders, r2], llmUse: { ...s.llmUse, ...patch } }
  }
  const call = (use: LlmCall['use']): LlmCall => ({ ...textCall, use })

  it('each use: its record (key only to that origin), model override and 考える量 (defaults 最小/低/中/最小)', async () => {
    const f = fakeFetch(() => chatOk('ok'))
    const s = twoRecords({
      summary: { recordId: 'r2', model: 'big-model', effort: 'high' },
      translate: { recordId: null, model: 'fast-model', effort: null },
    })
    const t = createLlmTransport(() => s, { fetch: f.fn })
    for (const u of ['cues', 'actions', 'summary', 'translate'] as const) await t.complete(call(u), never())
    const [cues, actions, summary, translate] = f.seen
    expect(cues?.url).toMatch(/^https:\/\/api\.openai\.com\//)
    expect(cues?.headers.get('authorization')).toBe(`Bearer ${KEY}`)
    expect(cues?.body).toMatchObject({ model: 'test-model', reasoning_effort: 'minimal' })
    expect(actions?.body).toMatchObject({ model: 'test-model', reasoning_effort: 'low' })
    expect(summary?.url).toMatch(/^https:\/\/openrouter\.ai\//)
    expect(summary?.headers.get('authorization')).toBe(`Bearer ${KEY2}`)
    expect(summary?.body).toMatchObject({ model: 'big-model', reasoning: { effort: 'high' } })
    // A model override never moves the key: same record origin and key.
    expect(translate?.url).toMatch(/^https:\/\/api\.openai\.com\//)
    expect(translate?.headers.get('authorization')).toBe(`Bearer ${KEY}`)
    expect(translate?.body).toMatchObject({ model: 'fast-model', reasoning_effort: 'minimal' })
  })

  it("preflight per use: a use's own record without a key blocks only that use; a missing record falls back to the default", async () => {
    const s = twoRecords({ summary: { recordId: 'r2', model: null, effort: null } }, '')
    const f = fakeFetch(() => chatOk('ok'))
    const t = createLlmTransport(() => s, { fetch: f.fn })
    expect(t.preflight('summary')).toBe('noKey')
    expect(t.preflight('cues')).toBeNull()
    await expect(t.complete(call('summary'), never())).rejects.toMatchObject({ reason: 'noKey' })
    expect(f.calls()).toBe(0)
    const gone = createLlmTransport(
      () => twoRecords({ actions: { recordId: 'deleted', model: null, effort: 'high' } }),
      {
        fetch: f.fn,
      },
    )
    await gone.complete(call('actions'), never())
    expect(f.seen[0]?.url).toMatch(/^https:\/\/api\.openai\.com\//)
    expect(f.seen[0]?.body).toMatchObject({ model: 'test-model', reasoning_effort: 'high' })
  })

  it('the 400 fallback is remembered per record + origin + model + effort: another use with another effort still tries it', async () => {
    const f = fakeFetch((req) =>
      'reasoning_effort' in req.body ? json({ error: { message: 'reasoning_effort unsupported' } }, 400) : chatOk('ok'),
    )
    const t = createLlmTransport(() => twoRecords(), { fetch: f.fn })
    await t.complete(call('cues'), never())
    await t.complete(call('cues'), never())
    expect(f.calls()).toBe(3) // first cue: rejected + retry; second: without the param
    await t.complete(call('actions'), never())
    expect(f.calls()).toBe(5)
    expect(f.seen[3]?.body.reasoning_effort).toBe('low')
  })
})

it.each(['chat', 'responses'] as const)(
  'history uses unconfirmed effort once and shares rejection memory (%s)',
  async (apiStyle) => {
    const settings = settingsWith({ presetId: 'openai', apiStyle })
    const rejected = vi.fn()
    const f = fakeFetch(() =>
      f.calls() === 1
        ? json({ error: { message: 'unsupported reasoning effort' } }, 400)
        : apiStyle === 'chat'
          ? chatOk('ok')
          : json({ status: 'completed', output_text: 'ok' }),
    )
    const t = createLlmTransport(() => settings, { fetch: f.fn })
    const call = { ...textCall, use: 'actions', singleAttempt: 'history', onHistoryEffortRejected: rejected } as const
    await expect(t.complete(call, never())).rejects.toMatchObject({ reason: 'badRequest' })
    expect(f.calls()).toBe(1)
    expect(rejected).toHaveBeenCalledOnce()
    expect(f.fn).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ redirect: 'error' }))
    const key = apiStyle === 'chat' ? 'reasoning_effort' : 'reasoning'
    expect(f.seen[0]?.body).toHaveProperty(key)
    expect(await t.complete(call, never())).toBe('ok')
    expect(f.seen[1]?.body).not.toHaveProperty(key)
  },
)
it.each(['length', 'content_filter', null])('history rejects unfinished chat %s', async (finish_reason) => {
  const f = fakeFetch(() => json({ choices: [{ finish_reason, message: { content: '{"sources":[1]}' } }] }))
  const settings = settingsWith({ presetId: 'openai', apiStyle: 'chat' })
  await expect(
    createLlmTransport(() => settings, { fetch: f.fn }).complete({ ...textCall, singleAttempt: 'history' }, never()),
  ).rejects.toMatchObject({ reason: 'invalid' })
  expect(f.calls()).toBe(1)
})

it.each([
  { output_text: '{"sources":[1]}' },
  { status: 'incomplete', output_text: '{"sources":[1]}' },
  {
    status: 'completed',
    output: [
      {
        type: 'message',
        status: 'completed',
        content: [{ type: 'refusal' }, { type: 'output_text', text: '{"sources":[1]}' }],
      },
    ],
  },
  {
    status: 'completed',
    output: [
      { type: 'function_call' },
      { type: 'message', status: 'completed', content: [{ type: 'output_text', text: '{"sources":[1]}' }] },
    ],
  },
])('history rejects missing completion, incomplete, refusal and tool responses %#', async (body) => {
  const f = fakeFetch(() => json(body))
  const settings = settingsWith({ presetId: 'openai', apiStyle: 'responses' })
  await expect(
    createLlmTransport(() => settings, { fetch: f.fn }).complete({ ...textCall, singleAttempt: 'history' }, never()),
  ).rejects.toMatchObject({ reason: 'invalid' })
  expect(f.calls()).toBe(1)
})

describe('I-147 reported token usage', () => {
  it.each([
    ['chat', true],
    ['chat', false],
    ['responses', true],
    ['responses', false],
  ] as const)('prices %s stream=%s once with cached input', async (apiStyle, stream) => {
    const s = settingsWith({ presetId: 'openai', apiStyle, model: 'gpt-4.1-mini' })
    const chat = apiStyle === 'chat'
    const usage = chat
      ? { prompt_tokens: 10000, completion_tokens: 1000, prompt_tokens_details: { cached_tokens: 2000 } }
      : { input_tokens: 10000, output_tokens: 1000, input_tokens_details: { cached_tokens: 2000 } }
    const f = fakeFetch(() =>
      stream
        ? sse(
            chat
              ? [chunk('文'), { usage, choices: [] }]
              : [
                  { type: 'response.output_text.delta', delta: '文' },
                  { type: 'response.completed', response: { usage } },
                ],
          )
        : json({ usage, ...(chat ? { choices: [{ message: { content: '文' } }] } : { output_text: '文' }) }),
    )
    const t = createLlmTransport(() => s, { fetch: f.fn })
    const settle = vi.fn(async () => {})
    const call = { ...textCall, receipt: { settle } }
    expect(await (stream ? t.stream(call, never(), () => {}) : t.complete(call, never()))).toBe('文')
    expect(settle).toHaveBeenCalledExactlyOnceWith(0.005)
    expect(f.seen[0]?.body.stream_options).toEqual(stream && chat ? { include_usage: true } : undefined)
  })
  it.each([
    { total_tokens: 1 },
    { completion_tokens: 1.1 },
    { prompt_tokens: -2 },
    { prompt_tokens_details: { cached_tokens: 11 } },
    { prompt_tokens: 1e20 },
  ])('keeps replies with inconsistent counters %j unpriced', async (extra) => {
    const f = fakeFetch(() =>
      json({ usage: { prompt_tokens: 10, completion_tokens: 1, ...extra }, choices: [{ message: { content: '文' } }] }),
    )
    const t = createLlmTransport(() => settingsWith({ presetId: 'openai', model: 'gpt-4.1-mini' }), { fetch: f.fn })
    const settle = vi.fn(async () => {})
    expect(await t.complete({ ...textCall, receipt: { settle } }, never())).toBe('文')
    expect(settle).not.toHaveBeenCalled()
  })
})

it('keeps custom rates local to record, exact endpoint and model and applies manual prices to compatible tiers', () => {
  const base = settingsWith({ presetId: 'groq', model: 'gpt-4.1-mini' })
  const r = base.llmProviders[0]!
  const s = {
    ...base,
    rates: [{ recordId: r.id, baseUrl: r.endpoint.baseUrl, model: r.model, input: 1, output: 2, cached: null }],
  }
  expect(priceFor(base, r)).toBeNull()
  expect(priceFor(s, { ...r, id: 'other' })).toBeNull()
  expect(priceFor(s, { ...r, model: r.model + '-new' })).toBeNull()
  const rate = priceFor(s, r)
  const usage = { prompt_tokens: 100, completion_tokens: 50 }
  expect(estimateUsd(rate, 'chat', { usage })).toBe(0.0002)
  expect(estimateUsd(rate, 'chat', { usage, service_tier: 'on_demand' })).toBe(0.0002)
  expect(parseSettings(JSON.stringify({ ...s, rates: [null, ...s.rates, {}] })).rates).toEqual(s.rates)
  expect(estimateUsd(rate, 'chat', { usage: { ...usage, prompt_tokens_details: { cached_tokens: 50 } } })).toBeNull()
  expect(
    putRecord(s, 'llm', { ...r, endpoint: { ...r.endpoint, baseUrl: 'https://api.openai.com/v1' } }).rates,
  ).toEqual([])
  expect(deleteRecord(s, 'llm', r.id).rates).toEqual([])
})
it('retains the effective model rate through an effort retry, even when rates change', async () => {
  let s = settingsWith({ presetId: 'openai', reasoningEffort: 'high' })
  s = { ...s, llmUse: { ...s.llmUse, actions: { model: 'gpt-4.1-mini', recordId: 'r1', effort: 'high' } } }
  const f = fakeFetch((req) => {
    s = {
      ...s,
      rates: [
        {
          recordId: 'r1',
          model: 'gpt-4.1-mini',
          baseUrl: 'https://api.openai.com/v1',
          input: 10,
          output: 10,
          cached: null,
        },
      ],
    }
    return 'reasoning_effort' in req.body
      ? json({ error: { message: 'reasoning_effort unsupported' } }, 400)
      : json({ usage: { prompt_tokens: 1000, completion_tokens: 1000 }, choices: [{ message: { content: '文' } }] })
  })
  const t = createLlmTransport(() => s, { fetch: f.fn })
  const settle = vi.fn(async () => {})
  expect(await t.complete({ ...textCall, use: 'actions', receipt: { settle } }, never())).toBe('文')
  expect(f.calls()).toBe(2)
  expect(settle).toHaveBeenCalledExactlyOnceWith(0.002)
})

it.each(['early', 'priority', 'aborted', 'unterminated', 'responses'] as const)(
  'does not settle %s usage as a final standard-rate stream',
  async (kind) => {
    const usage = { prompt_tokens: 10, completion_tokens: 1 }
    const bill = { usage, choices: [] }
    const events = {
      early: [{ ...chunk('A'), usage }, chunk('B')],
      priority: [{ ...chunk('A'), service_tier: 'priority' }, bill],
      aborted: [chunk('A'), bill, { choices: [{ finish_reason: 'length', delta: {} }] }],
      unterminated: [{ ...chunk('A'), usage }],
      responses: [
        { type: 'response.created', response: { service_tier: 'flex' } },
        { type: 'response.output_text.delta', delta: 'A' },
        { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 1 } } },
      ],
    }
    const f = fakeFetch(() => sse(events[kind]))
    const t = createLlmTransport(
      () =>
        settingsWith({
          presetId: 'openai',
          model: 'gpt-4.1-mini',
          apiStyle: kind === 'responses' ? 'responses' : 'chat',
        }),
      { fetch: f.fn },
    )
    const settle = vi.fn(async () => {})
    const result = t.stream({ ...textCall, receipt: { settle } }, never(), () => {})
    if (kind === 'aborted') await expect(result).rejects.toMatchObject({ reason: 'invalid' })
    else expect(await result).toBe(kind === 'early' ? 'AB' : 'A')
    expect(settle).not.toHaveBeenCalled()
  },
)

it('never credits a terminal usage chunk followed by an SDK stream error', async () => {
  const f = fakeFetch(() =>
    sse([
      chunk('文'),
      { choices: [], usage: { prompt_tokens: 200, completion_tokens: 1 } },
      { error: { message: 'interrupted' } },
    ]),
  )
  const t = createLlmTransport(() => settingsWith({ presetId: 'openai', model: 'gpt-4.1-mini' }), { fetch: f.fn })
  const settle = vi.fn(async () => {})
  await expect(t.stream({ ...textCall, receipt: { settle } }, never(), () => {})).rejects.toBeInstanceOf(LlmError)
  expect(settle).not.toHaveBeenCalled()
})

it('distinguishes free cache from unknown cache and falls back only for exact standard models', () => {
  const base = settingsWith({ presetId: 'openai', model: 'gpt-4.1-mini' })
  const model = base.llmProviders[0]!
  const custom = {
    recordId: model.id,
    baseUrl: model.endpoint.baseUrl,
    model: model.model,
    input: 5,
    output: 4,
    cached: 0,
  }
  const resolve = (cached: unknown) =>
    priceFor(parseSettings(JSON.stringify({ ...base, rates: [{ ...custom, cached }] })), model)
  const reply = {
    usage: { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 1000 }, completion_tokens: 1000 },
  }
  expect(estimateUsd(resolve(null), 'chat', reply)).toBeNull()
  expect(estimateUsd(resolve(0), 'chat', reply)).toBe(0.004)
  expect(resolve(-1)).toMatchObject({ manual: false, input: 0.4 })
  expect(priceFor(base, { ...model, model: model.model + '-proxy' })).toBeNull()
})

describe.each(['chat', 'responses'] as const)('%s stream tier', (apiStyle) => {
  it.each([
    ['auto', 'default', true],
    ['auto', 'auto', false],
    ['auto', undefined, false],
    ['auto', 'priority', false],
    ['flex', 'default', false],
  ] as const)('resolves tentative tier %s only with final standard tier %s', async (initial, final, priced) => {
    const f = fakeFetch(() =>
      sse(
        apiStyle === 'chat'
          ? [
              { ...chunk('文'), service_tier: initial },
              { choices: [], usage: { prompt_tokens: 1000, completion_tokens: 1000 }, service_tier: final },
            ]
          : [
              { type: 'response.created', response: { service_tier: initial } },
              { type: 'response.output_text.delta', delta: '文' },
              {
                type: 'response.completed',
                response: { service_tier: final, usage: { input_tokens: 1000, output_tokens: 1000 } },
              },
            ],
      ),
    )
    const t = createLlmTransport(() => settingsWith({ presetId: 'openai', apiStyle, model: 'gpt-4.1-mini' }), {
      fetch: f.fn,
    })
    const settle = vi.fn(async () => {})
    expect(await t.stream({ ...textCall, receipt: { settle } }, never(), () => {})).toBe('文')
    if (priced) expect(settle).toHaveBeenCalledExactlyOnceWith(0.002)
    else expect(settle).not.toHaveBeenCalled()
  })
})

import { recapPrompt, recapWire } from '../src/recap'

it.each(['chat', 'responses'] as const)(
  'uses the cited recap SDK schema and rejects incomplete %s replies without retry',
  async (apiStyle) => {
    const s = settingsWith({ presetId: 'openai', apiStyle })
    const raw = '{"points":[]}'
    const f = fakeFetch(() =>
      apiStyle === 'chat'
        ? json({ choices: [{ index: 0, finish_reason: 'length', message: { role: 'assistant', content: raw } }] })
        : json({ status: 'incomplete', output_text: raw }),
    )
    const t = createLlmTransport(() => s, { fetch: f.fn })
    await expect(
      t.complete(
        {
          kind: 'summary',
          use: 'summary',
          singleAttempt: 'recap',
          system: recapPrompt,
          user: '{}',
          maxTokens: 4096,
          schema: { name: 'saved_recap', zod: recapWire.responseSchema },
        },
        never(),
      ),
    ).rejects.toMatchObject({ reason: 'invalid' })
    expect(f.calls()).toBe(1)
    const body = f.seen[0]!.body
    const format = JSON.stringify(body.response_format ?? body.text)
    expect(format).toContain('saved_recap')
    expect(format).toContain('"quote"')
    expect(f.fn).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ redirect: 'error' }))
  },
)
it('extends only explicit recap requests to 90 seconds', async () => {
  const timers = { setTimeout: vi.fn(), clearTimeout: vi.fn() }
  const f = fakeFetch(() => chatOk('ok'))
  const t = createLlmTransport(() => settingsWith({ presetId: 'openai' }), { fetch: f.fn, timers })
  await t.complete({ ...textCall, kind: 'summary', singleAttempt: 'recap' }, never())
  await t.complete({ ...textCall, kind: 'summary' }, never())
  expect(timers.setTimeout.mock.calls.map((args) => args[1])).toEqual([90000, 30000])
  expect(recapPrompt).toContain('1800文字')
})

describe('§73 photo transport', () => {
  const photo = 'data:image/jpeg;base64,/9j/2Q=='
  const request = { ...textCall, use: 'actions', singleAttempt: 'history', photo } as const
  it.each(['chat', 'responses'] as const)('sends just one inline JPEG and no redirect via %s', async (apiStyle) => {
    const settings = settingsWith({ presetId: 'openai', apiStyle })
    const f = fakeFetch(() =>
      apiStyle === 'chat' ? chatOk('回答') : json({ status: 'completed', output_text: '回答' }),
    )
    const t = createLlmTransport(() => settings, { fetch: f.fn })
    expect(await t.complete(request, never())).toBe('回答')
    expect(f.calls()).toBe(1)
    expect(f.fn).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ redirect: 'error' }))
    const { body, url, headers } = f.seen[0]!
    expect(url).toBe('https://api.openai.com/v1/' + (apiStyle === 'chat' ? 'chat/completions' : 'responses'))
    expect(headers.get('authorization')).toBe('Bearer ' + KEY)
    expect(JSON.stringify(body).split(photo)).toHaveLength(2)
    if (apiStyle === 'chat')
      expect(body.messages).toEqual([
        { role: 'system', content: 'sys' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'usr' },
            { type: 'image_url', image_url: { url: photo, detail: 'auto' } },
          ],
        },
      ])
    else
      expect(body).toMatchObject({
        store: false,
        instructions: 'sys',
        input: [
          {
            role: 'user',
            content: [
              { type: 'input_text', text: 'usr' },
              { type: 'input_image', image_url: photo, detail: 'auto' },
            ],
          },
        ],
      })
  })
  it.each(['https://example.invalid/', 'data:image/svg+xml;base64,QQ==', 'data:image/jpeg;base64,not a jpeg', ''])(
    'rejects unsafe image %s before network',
    async (photo) => {
      const f = fakeFetch(() => chatOk('回答'))
      const t = createLlmTransport(() => settingsWith({ presetId: 'openai' }), { fetch: f.fn })
      await expect(t.complete({ ...request, photo }, never())).rejects.toBeDefined()
      expect(f.calls()).toBe(0)
    },
  )
  it('never falls back to sending the text after image rejection', async () => {
    const f = fakeFetch(() => json({ error: { message: 'unsupported image' } }, 400))
    const t = createLlmTransport(() => settingsWith({ presetId: 'openai' }), { fetch: f.fn })
    await expect(t.complete(request, never())).rejects.toMatchObject({ reason: 'badRequest' })
    expect(f.calls()).toBe(1)
    expect(JSON.stringify(f.seen[0]?.body)).toContain(photo)
  })
})
it.each(['chat', 'responses'] as const)(
  '§93 %s keeps calendar cue redirects disabled and respects revocation during effort fallback',
  async (apiStyle) => {
    for (const revoke of [false, true]) {
      const controller = new AbortController()
      const f = fakeFetch(() => {
        if (revoke) controller.abort()
        return json({ error: { message: 'Unsupported reasoning effort' } }, 400)
      })
      const t = createLlmTransport(() => settingsWith({ presetId: 'openai', apiStyle }), { fetch: f.fn })
      await expect(
        t.complete({ ...cueCall, user: '合成予定', rejectRedirects: true }, controller.signal),
      ).rejects.toBeInstanceOf(LlmError)
      expect(f.calls()).toBe(revoke ? 1 : 2)
      for (let n = 1; n <= f.calls(); n++) {
        expect(f.fn).toHaveBeenNthCalledWith(n, expect.anything(), expect.objectContaining({ redirect: 'error' }))
        expect(new URL(f.seen[n - 1]!.url).origin).toBe('https://api.openai.com')
      }
    }
  },
)
it.each([
  ['chat', 0],
  ['chat', 1],
  ['responses', 0],
  ['responses', 1],
] as const)('§94 %s checks meeting validity before dispatch after %i requests', async (apiStyle, allowed) => {
  let valid = allowed > 0
  const f = fakeFetch(() => {
    valid = false
    return json({ error: { message: 'Unsupported reasoning effort' } }, 400)
  })
  const t = createLlmTransport(() => settingsWith({ presetId: 'openai', apiStyle }), { fetch: f.fn })
  const call = { ...cueCall, user: '合成の会議', rejectRedirects: true, meetingValid: () => valid }
  await expect(t.complete(call, never())).rejects.toBeInstanceOf(LlmError)
  expect(f.calls()).toBe(allowed)
})

it.each([true, false])('§145 refuses a speech credential in a summary model (registered %s)', async (registered) => {
  const settings = structuredClone(settingsWith({ presetId: 'openai' }))
  const other = 'synthetic-speech-credential'
  settings.sttProviders[0]!.endpoint.apiKey = other
  settings.llmUse.summary.model = registered ? other : 'ab'.repeat(20)
  const f = fakeFetch(() => chatOk('{}'))
  const transport = createLlmTransport(() => settings, { fetch: f.fn })
  await transport.complete({ ...textCall, kind: 'summary', use: 'summary' }, never()).catch(() => {})
  expect(f.calls()).toBe(0)
  expect(transport.preflight('summary')).toBe('config')
})

it.each(['chat', 'responses'] as const)(
  '§286 %s verifies inbox permission immediately before dispatch',
  async (apiStyle) => {
    for (const state of ['expired', 'allowed', 'abort', 'failure']) {
      const f = fakeFetch(() => json({ error: { message: 'Unsupported reasoning effort' } }, 400))
      const t = createLlmTransport(() => settingsWith({ presetId: 'openai', apiStyle }), { fetch: f.fn })
      const lifetime = new AbortController()
      expect(t.preflight('actions')).toBeFalsy()
      const authorizeFetch = vi.fn(async () => {
        await Promise.resolve()
        if (state === 'abort') lifetime.abort()
        if (state === 'failure') throw Error()
        return state !== 'expired'
      })
      await expect(
        t.complete(
          { ...textCall, kind: 'action', use: 'actions', singleAttempt: 'history', authorizeFetch },
          lifetime.signal,
        ),
      ).rejects.toBeInstanceOf(LlmError)
      expect(authorizeFetch).toHaveBeenCalledOnce()
      expect(f.calls()).toBe(state === 'allowed' ? 1 : 0)
    }
  },
)
