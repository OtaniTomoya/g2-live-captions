import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agentEdit } from '../src/agent'
import { SettingsSchema } from '../src/config'
import { AppDB, localDay, partialEstimate, type Receipt, takeDailyCall } from '../src/db'
import { sendCommand } from '../src/terminal'

let db: AppDB
const key = 'synthetic-test-only'
const settings = SettingsSchema.parse({
  agents: [
    {
      id: crypto.randomUUID(),
      kind: 'model',
      label: '試験',
      endpoint: agentEdit(undefined, 'model', 'https://api.openai.com', key),
      model: 'example',
    },
  ],
  caps: { dailyCalls: 1 },
})
const row = settings.agents[0]!
beforeEach(() => {
  db = new AppDB(crypto.randomUUID())
})
afterEach(async () => {
  await db.delete()
})
function part(content: string, finish_reason: string | null = null) {
  return 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason }] }) + '\n\n'
}
function reply(body: string) {
  return new Response(body + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
}
function run(
  send: typeof fetch,
  text = '予定以外の質問',
  display = vi.fn(),
  active = () => true,
  signal = new AbortController().signal,
) {
  return sendCommand(db, settings, row, text, signal, active, display, send)
}
describe('§121 manual requests', () => {
  it('sends only approved plain text once and requires a final marker', async () => {
    const receive = vi.fn()
    const send = vi.fn(async () => reply(part('前半') + part('後半', 'stop')))
    expect(await run(send, '質問', receive)).toContain('受信しました')
    expect(receive.mock.calls).toEqual([['前半'], ['前半後半']])
    expect(send).toHaveBeenCalledExactlyOnceWith(
      'https://api.openai.com/v1/chat/completions',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
      }),
    )
    const init = vi.mocked<typeof fetch>(send).mock.calls[0]![1]!
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer ' + key)
    expect(JSON.parse(String(init.body))).toEqual({
      model: 'example',
      messages: [{ role: 'user', content: '質問' }],
      stream: true,
      max_completion_tokens: settings.caps.actionMaxTokens,
    })
    expect(await run(send)).toContain('上限')
    expect(send).toHaveBeenCalledOnce()
  })
  it('rejects empty, oversized, sensitive and stale requests before reservation', async () => {
    const send = vi.fn()
    for (const value of [' ', key, 'a'.repeat(2001), 'a\u202eb']) await run(send, value)
    await run(send, '質問', vi.fn(), () => false)
    expect(send).not.toHaveBeenCalled()
    expect(await db.usage.count()).toBe(0)
  })
  it.each([
    [401, '拒否'],
    [404, '404'],
    [429, '上限'],
    [503, 'エラー'],
  ] as const)('does not retry or expose %i bodies', async (code, notice) => {
    const send = vi.fn(async () => new Response(key, { status: code }))
    const result = await run(send)
    expect(result).toContain(notice)
    expect(result).not.toContain(key)
    expect(send).toHaveBeenCalledOnce()
  })
  it('does not count a truncated message as success', async () => {
    expect(await run(async () => reply(part('途中')))).toContain('完了しません')
  })
  it('clears accumulated text when a credential straddles chunks', async () => {
    const display = vi.fn()
    expect(await run(async () => reply(part('synthetic-') + part('test-only', 'stop')), '質問', display)).toContain(
      '表示できない',
    )
    expect(display).toHaveBeenLastCalledWith('')
    expect(JSON.stringify(display.mock.calls)).not.toContain('synthetic-')
  })
})

it('§121 permits browser requests only for the Anthropic preset', async () => {
  const endpoint = agentEdit(undefined, 'model', 'https://api.anthropic.com/v1', key)
  const agent = { ...row, endpoint }
  const send = vi.fn<typeof fetch>(async () => reply(part('完了', 'stop')))
  await sendCommand(
    db,
    { ...settings, agents: [agent] },
    agent,
    '質問',
    new AbortController().signal,
    () => true,
    vi.fn(),
    send,
  )
  const headers = new Headers(send.mock.calls[0]![1]?.headers)
  expect(headers.get('anthropic-dangerous-direct-browser-access')).toBe('true')
})

it('§121 flushes a complete trailing English word only after completion', async () => {
  const show = vi.fn()
  expect(await run(async () => reply(part('hello wor') + part('ld', 'stop')), '質問', show)).toContain('受信しました')
  expect(show.mock.calls).toEqual([['hello '], ['hello world']])
})
it('§121 does not execute tool calls or present them as success', async () => {
  const chunk = { choices: [{ index: 0, delta: { tool_calls: [{ type: 'function' }] }, finish_reason: 'tool_calls' }] }
  const show = vi.fn()
  expect(await run(async () => reply('data: ' + JSON.stringify(chunk) + '\n\n'), '質問', show)).toContain(
    '承認には対応',
  )
  expect(show).not.toHaveBeenCalled()
})
it('§121 stops after an aborted response even if the transport ignores cancellation', async () => {
  const parent = new AbortController()
  const display = vi.fn()
  const result = await run(
    async () => {
      parent.abort()
      return reply(part('遅着', 'stop'))
    },
    '質問',
    display,
    () => true,
    parent.signal,
  )
  expect(result).toContain('停止')
  expect(display).not.toHaveBeenCalled()
})

it('§121 checks cancellation again after reserving and before actual dispatch', async () => {
  const parent = new AbortController()
  const send = vi.fn()
  const original = db.deletion.get.bind(db.deletion)
  let calls = 0
  const read = vi.spyOn(db.deletion, 'get').mockImplementation(() => {
    const value = original('all')
    if (++calls === 2) parent.abort()
    return value
  })
  try {
    await run(send, '質問', vi.fn(), () => true, parent.signal)
    expect(calls).toBe(2)
    expect(send).not.toHaveBeenCalled()
    expect((await db.usage.toArray())[0]?.llmCalls).toBe(1)
  } finally {
    read.mockRestore()
  }
})

it('§121 rejects a crossed key before taking an allowance', async () => {
  const crossed = { ...row, endpoint: { ...row.endpoint, baseUrl: 'https://api.groq.com/openai/v1' } }
  const send = vi.fn()
  await sendCommand(
    db,
    { ...settings, agents: [crossed] },
    crossed,
    '質問',
    new AbortController().signal,
    () => true,
    vi.fn(),
    send,
  )
  expect(send).not.toHaveBeenCalled()
  expect(await db.usage.count()).toBe(0)
})

it.each([
  { error: { message: key }, delta: { content: 'エラー' } },
  { delta: { content: '不正', tool_calls: {} } },
  { delta: { content: '不正', role: 'user' } },
  { delta: { content: 42 } },
])('§121 rejects malformed or failed choices %# even with a stop marker', async (patch) => {
  const show = vi.fn()
  const chunk = { choices: [{ index: 0, finish_reason: 'stop', ...patch }] }
  const message = await run(async () => reply(part('途中') + 'data: ' + JSON.stringify(chunk) + '\n\n'), '質問', show)
  expect(message).not.toContain('受信しました')
  expect(message).not.toContain(key)
  expect(show.mock.calls).toEqual([['途中']])
})
it('§121 times out a stalled body without accepting partial results', async () => {
  const deadline = new AbortController()
  const clock = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
  try {
    const send = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode(part('途中')))
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
    )
    const result = await run(
      send,
      '質問',
      vi.fn(() => deadline.abort()),
    )
    expect(result).toContain('時間切れ')
    expect(send).toHaveBeenCalledOnce()
  } finally {
    clock.mockRestore()
  }
})

it('preserves a legacy priced subtotal while reserving an unpriced agent call', async () => {
  const now = Date.now()
  await db.usage.put({ day: localDay(now), llmCalls: 1, costUsd: 1.25 })
  await sendCommand(
    db,
    { ...settings, caps: { ...settings.caps, dailyCalls: 2 } },
    row,
    '質問',
    new AbortController().signal,
    () => true,
    vi.fn(),
    async () => reply(part('完了', 'stop')),
    () => now,
  )
  expect(partialEstimate((await db.usage.toArray())[0]!)).toEqual({ usd: 1.25, missing: 1 })
})

it('preserves the current ledger during overlapping settlement', async () => {
  const now = Date.now()
  const receipt: Receipt = {}
  await takeDailyCall(
    db,
    () => now,
    () => 2,
    undefined,
    { receipt },
  )
  await sendCommand(
    db,
    { ...settings, caps: { ...settings.caps, dailyCalls: 2 } },
    row,
    '質問',
    new AbortController().signal,
    () => true,
    vi.fn(),
    async () => reply(part('完了', 'stop')),
    () => now,
  )
  await receipt.settle!(1.25)
  expect(partialEstimate((await db.usage.toArray())[0]!)).toEqual({ usd: 1.25, missing: 1 })
})
it('rejects oversized replies and keeps an exact-length reply intact', async () => {
  const display = vi.fn()
  const body = '😀'.repeat(8000)
  expect(await run(async () => reply(part(body, 'stop')), '質問', display)).toContain('受信しました')
  expect(display).toHaveBeenLastCalledWith(body)
})
it('rejects replies over the character cap', async () => {
  const display = vi.fn()
  expect(await run(async () => reply(part('字'.repeat(16001), 'stop')), '質問', display)).toContain('表示できない')
  expect(display.mock.calls).toEqual([['']])
})
it('bounds bytes even with no content length and a short final answer', async () => {
  const display = vi.fn()
  const send = vi.fn(async () => reply(':' + 'あ'.repeat(700000) + '\n\n' + part('遅着', 'stop')))
  expect(await run(send, '質問', display)).not.toContain('受信しました')
  expect(display).not.toHaveBeenCalled()
  expect(send).toHaveBeenCalledOnce()
})

import { grantRoute } from '../src/cues/agent-route'
import { BUILTIN_MODES } from '../src/modes'

it.each(['ok', 'key', 'removed', 'revoked', 'renewed', 'stale', 'changed'] as const)(
  '§136 reserved mode dispatch %s',
  async (mode) => {
    const selected = { ...BUILTIN_MODES.find((m) => m.id === 'conversation')!, cueAgent: grantRoute(row) }
    await db.modes.put(selected)
    const slot = await takeDailyCall(db, Date.now, () => 1, new AbortController().signal, { receipt: {} })
    expect(slot.ok).toBe(true)
    if (mode === 'removed') await db.modes.delete(selected.id)
    if (mode === 'revoked') await db.modes.update(selected.id, { cueAgent: undefined })
    if (mode === 'renewed') await db.modes.update(selected.id, { cueAgent: grantRoute(row) })
    const send = vi.fn(async () => reply(part('候補', 'stop')))
    let active = true
    const result = sendCommand(
      db,
      settings,
      row,
      '会話',
      new AbortController().signal,
      () => active,
      vi.fn(),
      send,
      Date.now,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        mode: selected,
        day: mode === 'stale' ? 'yesterday' : localDay(Date.now()),
        surface: 'cueAgent',
        system: mode === 'key' ? key : '指示',
      },
    )
    if (mode === 'changed') active = false
    expect((await result).includes('受信しました')).toBe(mode === 'ok')
    expect(send).toHaveBeenCalledTimes(mode === 'ok' ? 1 : 0)
    if (mode === 'ok') {
      const init = vi.mocked<typeof fetch>(send).mock.calls[0]![1]!
      expect(JSON.parse(String(init.body))).toMatchObject({
        messages: [
          { role: 'system', content: '指示' },
          { role: 'user', content: '会話' },
        ],
        max_completion_tokens: settings.caps.cueMaxTokens,
      })
    }
  },
)
