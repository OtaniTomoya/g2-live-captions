import { describe, expect, it, vi } from 'vitest'
import { editRecordEndpoint, type LlmRecord, newLlmRecord, parseSettings, type Settings } from '../src/config'
import {
  LLM_EFFORT_UNSUPPORTED,
  LLM_FAILURE_MESSAGE,
  LLM_TEST_MAX_TOKENS,
  LLM_TEST_OK,
  testLlmConnection,
} from '../src/llm/check'
import { FAKE_LLM_KEY } from './helpers/ui'

const settingsWith = (key: string): { s: Settings; r: LlmRecord } => {
  const base = newLlmRecord('openai', 'r1')
  const r: LlmRecord = { ...editRecordEndpoint(base, base.endpoint.baseUrl, key), model: 'test-model' }
  return { s: { ...parseSettings(''), llmProviders: [], activeLlmId: null }, r }
}

const chatOk = (content: string) =>
  new Response(
    JSON.stringify({
      id: 'x',
      object: 'chat.completion',
      created: 0,
      model: 'm',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )

describe('testLlmConnection (SPEC §8)', () => {
  it('one tiny request to the record origin only, key in the header; an unsaved record works', async () => {
    const { s, r } = settingsWith(FAKE_LLM_KEY)
    const seen: { url: string; auth: string; body: Record<string, unknown> }[] = []
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({
        url: String(input instanceof Request ? input.url : input),
        auth: new Headers(init?.headers).get('authorization') ?? '',
        body: JSON.parse(String(init?.body ?? '{}')),
      })
      return chatOk('OK')
    })
    expect(await testLlmConnection(r, s, { fetch: fetchFn as unknown as typeof fetch })).toEqual({
      ok: true,
      message: LLM_TEST_OK,
    })
    expect(seen).toHaveLength(1)
    expect(new URL(seen[0]?.url ?? '').origin).toBe(new URL(r.endpoint.baseUrl).origin)
    expect(seen[0]?.auth).toBe(`Bearer ${FAKE_LLM_KEY}`)
    expect(seen[0]?.body.max_completion_tokens).toBe(LLM_TEST_MAX_TOKENS)
  })

  it('empty answer counts as reachable; 401 → key message; missing key → no request', async () => {
    const { s, r } = settingsWith(FAKE_LLM_KEY)
    const empty = vi.fn(async () => chatOk(''))
    expect((await testLlmConnection(r, s, { fetch: empty as unknown as typeof fetch })).ok).toBe(true)
    const f401 = vi.fn(async () => new Response('{"error":{"message":"bad"}}', { status: 401 }))
    expect(await testLlmConnection(r, s, { fetch: f401 as unknown as typeof fetch })).toEqual({
      ok: false,
      message: LLM_FAILURE_MESSAGE.auth,
    })
    const none = settingsWith('')
    const f = vi.fn()
    const res = await testLlmConnection(none.r, none.s, { fetch: f as unknown as typeof fetch })
    expect(res).toEqual({ ok: false, message: LLM_FAILURE_MESSAGE.noKey })
    expect(f).not.toHaveBeenCalled()
  })

  it('model rejecting 考える量 → still OK, with the note (SPEC §8)', async () => {
    const { s, r } = settingsWith(FAKE_LLM_KEY)
    const fetchFn = vi.fn(async (_i: RequestInfo | URL, init?: RequestInit) =>
      String(init?.body).includes('reasoning_effort')
        ? new Response('{"error":{"message":"reasoning_effort is not supported"}}', {
            status: 400,
            headers: { 'content-type': 'application/json' },
          })
        : chatOk('OK'),
    )
    expect(await testLlmConnection(r, s, { fetch: fetchFn as unknown as typeof fetch })).toEqual({
      ok: true,
      message: LLM_TEST_OK,
      note: LLM_EFFORT_UNSUPPORTED,
    })
    expect(fetchFn).toHaveBeenCalledTimes(2)
  })
})
