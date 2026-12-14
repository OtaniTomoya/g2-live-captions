import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { editRecordEndpoint, type LlmRecord, newLlmRecord, parseSettings, type Settings } from '../src/config'
import { AppDB, usageOn } from '../src/db'
import {
  LLM_EFFORT_UNSUPPORTED,
  LLM_FAILURE_MESSAGE,
  LLM_TEST_MAX_TOKENS,
  LLM_TEST_OK,
  testLlmConnection,
} from '../src/llm/check'
import { FAKE_LLM_KEY } from './helpers/ui'

let db: AppDB
beforeEach(() => {
  db = new AppDB('test-llm-check')
})
afterEach(async () => {
  await db.delete()
})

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
  it('guards the provider test after preflight with the same persistent daily cap', async () => {
    const { s, r } = settingsWith(FAKE_LLM_KEY)
    const settings = { ...s, caps: { ...s.caps, dailyCalls: 1 } }
    const fetch = vi.fn(async () => chatOk('OK'))
    const opts = { db, fetch, now: () => 0 }
    const write = vi.spyOn(db.usage, 'put').mockRejectedValueOnce(new Error('private details'))
    await testLlmConnection(settingsWith('').r, settings, opts)
    expect(write).not.toHaveBeenCalled()
    expect(await testLlmConnection(r, settings, opts)).toEqual({
      ok: false,
      message: expect.stringContaining('利用回数'),
    })
    expect(fetch).not.toHaveBeenCalled()
    expect((await testLlmConnection(r, settings, opts)).ok).toBe(true)
    expect((await testLlmConnection(r, settings, opts)).message).toBe(LLM_FAILURE_MESSAGE.cap)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect((await usageOn(db, 0)).llmCalls).toBe(1)
  })

  it('rechecks the local day when a provider test crosses midnight during reservation', async () => {
    const { s, r } = settingsWith(FAKE_LLM_KEY)
    const day1 = new Date(2026, 11, 14, 23, 59).getTime()
    const day2 = day1 + 120_000
    let now = day1
    db.usage.hook('creating', () => {
      now = day2
    })
    const fetch = vi.fn(async () => chatOk('OK'))
    expect((await testLlmConnection(r, s, { db, fetch, now: () => now })).ok).toBe(true)
    expect((await usageOn(db, day1)).llmCalls).toBe(0)
    expect((await usageOn(db, day2)).llmCalls).toBe(1)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('a closed database blocks the test without assuming the device is out of space', async () => {
    const { s, r } = settingsWith(FAKE_LLM_KEY)
    const fetch = vi.fn(async () => chatOk('OK'))
    await db.open()
    db.close()
    const result = await testLlmConnection(r, s, { db, fetch })
    expect(result.message).toContain('利用回数')
    expect(result.message).not.toContain('空き容量')
    expect(fetch).not.toHaveBeenCalled()
  })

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
    expect(await testLlmConnection(r, s, { db, fetch: fetchFn as unknown as typeof fetch })).toEqual({
      ok: true,
      message: LLM_TEST_OK,
    })
    expect(seen).toHaveLength(1)
    expect(new URL(seen[0]?.url ?? '').origin).toBe(new URL(r.endpoint.baseUrl).origin)
    expect(seen[0]?.auth).toBe(`Bearer ${FAKE_LLM_KEY}`)
    expect(seen[0]?.body.max_completion_tokens).toBe(LLM_TEST_MAX_TOKENS)
  })

  it('a reasoning-only assistant message with omitted content still proves reachability', async () => {
    const { s, r } = settingsWith(FAKE_LLM_KEY)
    const data = { choices: [{ message: { role: 'assistant' }, finish_reason: 'length' }] }
    const fetch = vi.fn(
      async () => new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } }),
    )
    expect(await testLlmConnection(r, s, { db, fetch })).toEqual({ ok: true, message: LLM_TEST_OK })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect((await usageOn(db, Date.now())).llmCalls).toBe(1)
  })

  it('an unreadable HTTP success does not recommend a schema change or expose the body', async () => {
    const { s, r } = settingsWith(FAKE_LLM_KEY)
    const fetch = vi.fn(async () => new Response('<html>private detail</html>', { status: 200 }))
    expect(await testLlmConnection(r, s, { db, fetch })).toEqual({
      ok: false,
      message: 'AIの応答を読み取れません。通信状態と接続先の設定を確認してください',
    })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('empty answer counts as reachable; 401 → key message; missing key → no request', async () => {
    const { s, r } = settingsWith(FAKE_LLM_KEY)
    const empty = vi.fn(async () => chatOk(''))
    expect((await testLlmConnection(r, s, { db, fetch: empty as unknown as typeof fetch })).ok).toBe(true)
    const f401 = vi.fn(async () => new Response('{"error":{"message":"bad"}}', { status: 401 }))
    expect(await testLlmConnection(r, s, { db, fetch: f401 as unknown as typeof fetch })).toEqual({
      ok: false,
      message: LLM_FAILURE_MESSAGE.auth,
    })
    const none = settingsWith('')
    const f = vi.fn()
    const res = await testLlmConnection(none.r, none.s, { db, fetch: f as unknown as typeof fetch })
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
    expect(await testLlmConnection(r, s, { db, fetch: fetchFn as unknown as typeof fetch })).toEqual({
      ok: true,
      message: LLM_TEST_OK,
      note: LLM_EFFORT_UNSUPPORTED,
    })
    expect(fetchFn).toHaveBeenCalledTimes(2)
  })
})
