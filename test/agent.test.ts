import { describe, expect, it, vi } from 'vitest'
import { agentBase, agentEdit, agentIssue, testAgent } from '../src/agent'
import { type AgentRecord, containsCredential, parseSettings, redact, SettingsSchema, withoutKeys } from '../src/config'
import { AGENT_ORIGINS } from '../src/providers'

const origin = 'https://api.openai.com'
const key = 'synthetic-test-only'
const record: AgentRecord = {
  id: crypto.randomUUID(),
  kind: 'model',
  label: '確認用',
  model: 'small',
  endpoint: agentEdit(undefined, 'model', origin, key),
}
const settings = SettingsSchema.parse({ agents: [record] })
const signal = new AbortController().signal
describe('§120 agent connections', () => {
  it('keeps the key only on the exact same service', () => {
    expect(agentEdit(record, 'model', origin + '/v1/', '').apiKey).toBe(key)
    expect(agentEdit(record, 'model', 'https://api.groq.com/openai', '').apiKey).toBe('')
    expect(agentEdit(record, 'openclaw', origin, '').apiKey).toBe('')
    expect(containsCredential(key, settings)).toBe(true)
    expect(redact('example ' + key, settings)).not.toContain(key)
    expect(JSON.stringify(withoutKeys(settings))).not.toContain(key)
  })
  it.each(['.invalid', '.', ':444', '/v1/../v1', '/v1#', '/v1?', '@example.invalid', '/v1/models', '/v1%2f'])(
    'rejects changed target %s',
    async (suffix) => {
      expect(agentBase('model', origin + suffix)).toBeUndefined()
      const send = vi.fn()
      await testAgent(
        { ...settings, agents: [{ ...record, endpoint: { ...record.endpoint, baseUrl: origin + suffix } }] },
        record.id,
        signal,
        send,
      )
      expect(send).not.toHaveBeenCalled()
    },
  )
  it('only requests the model list on an explicit test', async () => {
    const send = vi.fn(async () => Response.json({ data: [{ id: 'test' }] }))
    expect(await testAgent(settings, record.id, signal, send)).toContain('取得できました')
    expect(send).toHaveBeenCalledExactlyOnceWith(
      origin + '/v1/models',
      expect.objectContaining({
        redirect: 'error',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        headers: expect.objectContaining({ Authorization: 'Bearer ' + key }),
      }),
    )
  })
  it.each([
    [401, '拒否'],
    [403, '拒否'],
    [404, '404'],
    [429, '上限'],
    [500, '接続できません'],
    [200, '確認できません'],
  ] as const)('does not repeat or echo status %i', async (status, message) => {
    const send = vi.fn(async () => new Response(key, { status }))
    const result = await testAgent(settings, record.id, signal, send)
    expect(result).toContain(message)
    expect(result).not.toContain(key)
    expect(send).toHaveBeenCalledOnce()
  })
  it('never sends after cancellation and ignores a late reply', async () => {
    const ac = new AbortController()
    const send = vi.fn(async () => {
      ac.abort()
      return Response.json({ data: [{ id: 'test' }] })
    })
    expect(await testAgent(settings, record.id, ac.signal, send)).toContain('中止')
    await testAgent(settings, record.id, ac.signal, send)
    expect(send).toHaveBeenCalledOnce()
  })
})

describe('§120 private endpoints', () => {
  it.each(['hermes', 'openclaw'] as const)('isolates %s by hostname', async (kind) => {
    const site = 'https://example.invalid:8642'
    const other = kind === 'hermes' ? 'openclaw' : 'hermes'
    vi.stubGlobal('origin', 'https://app.invalid')
    const allowed = new Set([site, origin, 'https://app.invalid:1234', 'https://api.deepgram.com'])
    const duplicate = new Set<string>()
    const before = AGENT_ORIGINS[kind],
      second = AGENT_ORIGINS[other]
    try {
      AGENT_ORIGINS[kind] = allowed
      AGENT_ORIGINS[other] = duplicate
      for (const url of [...allowed].slice(1)) expect(agentBase(kind, url)).toBeUndefined()
      const endpoint = agentEdit(undefined, kind, site, key)
      const row = { ...record, kind, endpoint, model: '' }
      const local = { ...settings, agents: [row] }
      const send = vi.fn(async () => Response.json({ data: [{ id: 'ok' }] }))
      await testAgent(local, row.id, signal, send)
      expect(send).toHaveBeenCalledWith(site + '/v1/models', expect.anything())
      duplicate.add('https://example.invalid')
      await testAgent(local, row.id, signal, send)
      expect(send).toHaveBeenCalledOnce()
    } finally {
      AGENT_ORIGINS[kind] = before
      AGENT_ORIGINS[other] = second
      vi.unstubAllGlobals()
    }
  })
  it('rejects credentials in labels, missing models and changed key origins', () => {
    for (const patch of [
      { label: key },
      { model: key },
      { model: '' },
      { endpoint: { ...record.endpoint, keyOrigin: 'https://elsewhere.invalid' } },
    ])
      expect(agentIssue({ ...record, ...patch }, settings)).toBeTruthy()
  })
  it('bounds the response and deadline', async () => {
    expect(
      await testAgent(settings, record.id, signal, async () => Response.json({ data: [{ id: 'a'.repeat(2097152) }] })),
    ).toContain('確認できません')
    const timeout = new AbortController()
    const clock = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout.signal)
    try {
      const result = testAgent(settings, record.id, signal, () => new Promise(() => {}))
      timeout.abort()
      expect(await result).toContain('時間内')
    } finally {
      clock.mockRestore()
    }
  })
})

it.each([{ data: [{ id: ' ' }] }, { data: Array(4097).fill({ id: 'ok' }) }, { data: [null] }])(
  '§120 rejects incompatible model lists %#',
  async ({ data }) => {
    expect(await testAgent(settings, record.id, signal, async () => Response.json({ data }))).toContain('形式')
  },
)

it.each(['https://api.anthropic.com/v1', 'https://api.openai.com/v1'])(
  '§120 uses provider-specific model list headers only for %s',
  async (base) => {
    const target = { ...record, endpoint: agentEdit(undefined, 'model', base, key) }
    const send = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'example' }] }))
    await testAgent({ ...settings, agents: [target] }, target.id, signal, send)
    const headers = new Headers(send.mock.calls[0]![1]?.headers)
    const anthropic = base === 'https://api.anthropic.com/v1'
    expect(headers.get('anthropic-dangerous-direct-browser-access')).toBe(anthropic ? 'true' : null)
    expect(headers.get('anthropic-version')).toBe(anthropic ? '2023-06-01' : null)
    expect(headers.get('x-api-key')).toBe(anthropic ? key : null)
    expect(headers.get('Authorization')).toBe(anthropic ? null : 'Bearer ' + key)
  },
)

it('§128 restores only a registered Ask destination and omits it from exports', () => {
  const selected = parseSettings(JSON.stringify({ ...settings, askAgentId: record.id }))
  expect(selected.askAgentId).toBe(record.id)
  expect(withoutKeys(selected).askAgentId).toBeNull()
  expect(parseSettings(JSON.stringify({ ...selected, agents: [] })).askAgentId).toBeNull()
})
it.each(['key', 'model', 'label'])('never contacts an agent with a misplaced script credential (%s)', async (field) => {
  const scriptKey = 'g2sc_' + 'y'.repeat(42) + '-'
  const changed =
    field === 'key'
      ? { ...record, endpoint: agentEdit(record, 'model', origin, scriptKey) }
      : { ...record, [field]: scriptKey }
  const send = vi.fn(async () => Response.json({ data: [] }))
  const result = await testAgent({ ...settings, agents: [changed] }, record.id, signal, send)
  expect(result.includes(scriptKey)).toBe(false)
  expect(send.mock.calls.length).toBe(0)
})
