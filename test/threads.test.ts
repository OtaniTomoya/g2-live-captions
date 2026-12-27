import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SettingsSchema } from '../src/config'
import { AppDB, localDay } from '../src/db'
import { AGENT_ORIGINS } from '../src/providers'
import type { Recap } from '../src/recap'
import { COMMAND_SUCCESS, memoryText, sendCommand } from '../src/terminal'
import { type Thread, threads } from '../src/threads'
import { session } from './helpers/lifecycle'

const origin = 'https://assistant.invalid'
const key = 'synthetic-thread-key'
const settings = SettingsSchema.parse({
  agents: [
    {
      id: crypto.randomUUID(),
      kind: 'hermes',
      label: '仕事',
      endpoint: { baseUrl: origin + '/v1', apiKey: key, keyOrigin: origin },
      model: '',
    },
  ],
})
const record = settings.agents[0]!
const thread = { record, id: 'api_123_abcd', title: '企画' }
const before = AGENT_ORIGINS.hermes
const signal = new AbortController().signal
let db: AppDB
beforeEach(() => {
  vi.stubGlobal('origin', 'https://app.invalid')
  AGENT_ORIGINS.hermes = new Set([origin])
  db = new AppDB(crypto.randomUUID())
})
afterEach(async () => {
  AGENT_ORIGINS.hermes = before
  vi.unstubAllGlobals()
  await db.delete()
})
function command(send: typeof fetch, selected?: Thread, display = vi.fn()) {
  return sendCommand(db, settings, record, '続けて', signal, () => true, display, send, Date.now, undefined, selected)
}
it('§129 isolates identical standalone requests', async () => {
  const send = vi.fn<typeof fetch>(
    async () =>
      new Response(
        'data: {"choices":[{"index":0,"delta":{"content":"回答"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
  )
  for (let i = 0; i < 2; i++) expect(await command(send)).toBe(COMMAND_SUCCESS)
  const ids = send.mock.calls.map((c) => new Headers(c[1]?.headers).get('X-Hermes-Session-Id'))
  expect(ids[0]).toBeTruthy()
  expect(ids[1]).not.toBe(ids[0])
})
it('§129 pages, creates and reads only plain turns on the configured server', async () => {
  const session = { id: thread.id, title: thread.title }
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: [session], has_more: false }))
    .mockResolvedValueOnce(Response.json({ session }, { status: 201 }))
    .mockResolvedValueOnce(
      Response.json({
        session_id: thread.id,
        data: [
          { role: 'tool', content: 'secret' },
          { role: 'user', content: '確認' },
          { role: 'assistant', content: key },
        ],
      }),
    )
  expect(await threads(settings, record, { offset: 20 }, signal, send)).toEqual({ threads: [thread], next: false })
  expect(await threads(settings, record, { title: '企画' }, signal, send)).toEqual({ selected: thread, messages: [] })
  expect(await threads(settings, record, { thread }, signal, send)).toEqual({
    selected: thread,
    messages: [
      { role: 'user', content: '確認' },
      { role: 'assistant', content: '***' },
    ],
  })
  expect(send.mock.calls.map((c) => c[0])).toEqual(
    ['?limit=20&offset=20', '', '/api_123_abcd/messages?order=latest&limit=20&inline_images=false'].map(
      (s) => origin + '/api/sessions' + s,
    ),
  )
  expect(send.mock.calls[1]?.[1]?.body).toBe('{"title":"企画"}')
  for (const [, init] of send.mock.calls) {
    expect(init).toMatchObject({
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    })
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer ' + key)
  }
})
it('§129 does not dispatch a stale record, key, invalid path or private read', async () => {
  const send = vi.fn<typeof fetch>()
  for (const t of [
    { ...thread, record: { ...record } },
    { ...thread, id: key },
    { ...thread, id: '../different' },
  ]) {
    expect(await threads(settings, record, { thread: t }, signal, send)).toHaveProperty('error')
    expect(await command(send, t)).not.toBe(COMMAND_SUCCESS)
  }
  await threads(settings, record, { title: key }, signal, send)
  await threads({ ...settings, privateMode: true }, record, { offset: 0 }, signal, send)
  expect(send).not.toHaveBeenCalled()
  expect(await db.usage.count()).toBe(0)
})
it.each([
  'complete',
  'disconnect',
  'session_id',
  'run_id',
  'message_id',
  'failed',
  'credential',
  'wrongStart',
  'wrongRun',
  'wrongSession',
  'wrongRole',
])('§129 verifies the selected stream on %s', async (mode) => {
  const identity = { run_id: 'run_1', session_id: thread.id, message_id: 'msg_1' }
  const frame = (name: string, data: object) =>
    'event: ' + name + '\ndata: ' + JSON.stringify({ ...identity, ...data }) + '\n\n'
  const stream =
    frame('run.started', { message_id: undefined, run_id: mode === 'wrongRun' ? 'different' : identity.run_id }) +
    frame('message.started', {
      message_id: undefined,
      session_id: mode === 'wrongSession' ? 'different' : thread.id,
      message: {
        id: mode === 'wrongStart' ? 'different' : identity.message_id,
        role: mode === 'wrongRole' ? 'user' : 'assistant',
      },
    }) +
    frame('assistant.delta', { delta: '途中' }) +
    frame('assistant.completed', { content: mode === 'credential' ? key : '回答' }) +
    (mode === 'disconnect' ? '' : frame(mode === 'failed' ? 'run.failed' : 'run.completed', { [mode]: 'other' }))
  const send = vi.fn<typeof fetch>(
    async () => new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }),
  )
  const display = vi.fn()
  const result = await command(send, thread, display)
  if (mode === 'disconnect') expect(result).toContain('完了しませんでした')
  if (mode === 'failed') expect(result).toContain('処理に失敗')
  if (mode === 'session_id') expect(result).toContain('形式')
  expect(result === COMMAND_SUCCESS).toBe(mode === 'complete')
  expect(send).toHaveBeenCalledExactlyOnceWith(
    origin + '/api/sessions/' + thread.id + '/chat/stream',
    expect.objectContaining({ method: 'POST', body: '{"input":"続けて"}' }),
  )
  expect(display.mock.calls.flat().includes('回答')).toBe(mode === 'complete')
  expect(JSON.stringify(display.mock.calls)).not.toContain(key)
})

it('rejects JSON and CSV escapes of another stored credential before creation', async () => {
  const secret = 'synthetic"only'
  const s = {
    ...settings,
    agents: [record, { ...record, id: crypto.randomUUID(), endpoint: { ...record.endpoint, apiKey: secret } }],
  }
  const send = vi.fn<typeof fetch>(async () => new Response(null, { status: 500 }))
  for (const title of [JSON.stringify(secret), secret.replaceAll('"', '""')])
    await threads(s, record, { title }, signal, send)
  expect(send).not.toHaveBeenCalled()
})

it.each([
  [401, 'キー'],
  [404, '404'],
  [429, '上限'],
  [500, 'エラー'],
] as const)('reports thread HTTP %i', async (status, text) => {
  const send = vi.fn<typeof fetch>(async () => new Response(key, { status }))
  expect(await command(send, thread)).toContain(text)
  expect(send).toHaveBeenCalledOnce()
})
it('reports network failure when the stream cannot open', async () => {
  expect(await command(vi.fn<typeof fetch>().mockRejectedValue(new Error()), thread)).toContain('接続できませんでした')
})
it('distinguishes a broken response body after a delta from a malformed event', async () => {
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller
      controller.enqueue(
        new TextEncoder().encode(
          'event: assistant.delta\ndata: {"session_id":"api_123_abcd","run_id":"r","message_id":"m","delta":"一部"}\n\n',
        ),
      )
    },
  })
  const display = vi.fn(() => stream.error(new TypeError('interrupted')))
  const send = vi.fn<typeof fetch>(async () => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }))
  expect(await command(send, thread, display)).toContain('完了しませんでした')
  expect(display).toHaveBeenCalledWith('一部')
  expect(send).toHaveBeenCalledOnce()
})

it.each([true, false, undefined, 'false'])(
  '§129 reads has_more=%s independently of extra pinned rows',
  async (flag) => {
    const data = Array.from({ length: 21 }, (_, i) => ({ id: 'thread_' + i, title: '会話', pinned: i < 20 }))
    const send = vi.fn<typeof fetch>(async () => Response.json({ data, has_more: flag }))
    const page = await threads(settings, record, { offset: 0 }, signal, send)
    if (typeof flag !== 'boolean') expect(page).toHaveProperty('error')
    else {
      expect(page).toMatchObject({ next: flag })
      expect('threads' in page && page.threads.at(-1)?.id).toBe('thread_20')
    }
  },
)

it.each([
  'ok',
  'large',
  'multiline',
  'split',
  'key',
  'private',
  'removed',
  'replaced',
  'edited',
  'changed',
  'beforeFetch',
  'budget',
  'target',
  'tampered',
  'ordinary',
] as const)('§133 shares only current agent memory %s', async (mode) => {
  const s = { ...settings, defaultAgentId: record.id }
  const sessionId = 'private-id'
  const point = {
    kind: 'overview' as const,
    text: '説明内容',
    sources: [{ id: 1, start: 0, quote: '元発言は送らない' }],
  }
  const recap: Recap = {
    sessionId,
    generation: 'gen1',
    revision: 0,
    style: '簡潔',
    at: 1,
    template: { name: '個人用', id: 'template', version: 1 },
    count: 1,
    points: [point],
  }
  if (mode === 'large' || mode === 'ordinary')
    recap.points = Array.from({ length: 32 }, () => ({ ...point, text: '字'.repeat(500) }))
  if (mode === 'multiline') recap.points = [{ ...point, text: point.text + '\r\n担当は👩‍💻' }]
  if (mode === 'split') {
    expect(memoryText({ ...recap, points: [{ ...point, text: 'synthetic-\u200dthread-key' }] }, s)).toBeNull()
    expect(
      memoryText(
        {
          ...recap,
          points: [
            { ...point, text: 'synthetic-' },
            { ...point, text: 'thread-key' },
          ],
        },
        s,
      ),
    ).toBeNull()
    return
  }
  await db.sessions.add({ ...session(sessionId), endedAt: 1234 })
  await db.recaps.add(recap)
  const text = memoryText(recap, s)!
  expect(text).toContain(mode === 'large' || mode === 'ordinary' ? '字'.repeat(500) : point.text)
  expect(text).not.toContain(point.sources[0]!.quote)
  expect(text).not.toContain(sessionId)
  if (mode === 'budget') await db.usage.put({ day: localDay(Date.now()), llmCalls: s.caps.dailyCalls, costUsd: null })
  if (mode === 'removed') await db.sessions.delete(sessionId)
  if (mode === 'replaced') await db.recaps.update(sessionId, { generation: 'gen2' })
  if (mode === 'edited') await db.sessions.update(sessionId, { transcriptRevision: 1 })
  if (mode === 'changed') await db.recaps.update(sessionId, { points: [{ ...point, text: '別の内容' }] })
  if (mode === 'beforeFetch') vi.spyOn(db.recaps, 'get').mockResolvedValueOnce(recap).mockResolvedValueOnce(undefined)
  if (mode === 'key') recap.points = [{ ...point, text: key }]
  const send = vi.fn<typeof fetch>(
    async () =>
      new Response(
        'data: {"choices":[{"index":0,"delta":{"content":"受信しました"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
  )
  const result = await sendCommand(
    db,
    { ...s, privateMode: mode === 'private', defaultAgentId: mode === 'target' ? null : record.id },
    record,
    mode === 'tampered' ? '他の指示' : text,
    signal,
    () => true,
    vi.fn(),
    send,
    Date.now,
    undefined,
    undefined,
    mode === 'ordinary' ? undefined : recap,
  )
  if (mode === 'ok' || mode === 'large' || mode === 'multiline') {
    expect(result).toBe(COMMAND_SUCCESS)
    expect(send).toHaveBeenCalledOnce()
    expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body)).messages).toEqual([{ role: 'user', content: text }])
  } else {
    expect(result).not.toBe(COMMAND_SUCCESS)
    expect(send).not.toHaveBeenCalled()
  }
})
