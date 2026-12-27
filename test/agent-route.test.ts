import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agentReply } from '../src/cues/agent-route'
import { realTimers } from '../src/llm/client'

describe('§136 agent cutoff', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })
  it.each([11999, 12000, 12001])('buffers until completion at %i ms', async (ms) => {
    let finish!: (text: string) => void
    const pending = new Promise<string>((resolve) => {
      finish = resolve
    })
    const parent = new AbortController()
    const request = vi.fn((_signal: AbortSignal) => pending)
    const result = agentReply(parent.signal, () => true, request, realTimers, Date.now)
    await vi.advanceTimersByTimeAsync(ms)
    if (ms >= 12000) expect(request.mock.calls[0]![0].aborted).toBe(true)
    finish('返答')
    expect(await result).toBe(ms < 12000 ? '返答' : null)
    expect(vi.getTimerCount()).toBe(0)
    expect(request).toHaveBeenCalledOnce()
  })
  it.each(['exit', 'revoked', 'before'] as const)('never permits fallback after %s', async (mode) => {
    const parent = new AbortController()
    let finish!: (text: string) => void
    const pending = new Promise<string>((resolve) => {
      finish = resolve
    })
    const request = vi.fn(() => pending)
    let active = mode !== 'before'
    const result = agentReply(parent.signal, () => active, request, realTimers, Date.now)
    if (mode === 'exit') parent.abort()
    else if (mode === 'revoked') {
      active = false
      finish('遅着')
    }
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(request).toHaveBeenCalledTimes(mode === 'before' ? 0 : 1)
    expect(vi.getTimerCount()).toBe(0)
  })
  it('discards a late result even if the timer callback has been throttled', async () => {
    const result = agentReply(
      new AbortController().signal,
      () => true,
      async () => '遅着',
      realTimers,
      Date.now,
    )
    vi.setSystemTime(Date.now() + 12001)
    expect(await result).toBeNull()
  })
})

import { agentEdit } from '../src/agent'
import { SettingsSchema } from '../src/config'
import { grantRoute, routeAgent } from '../src/cues/agent-route'
import { BUILTIN_MODES, ModeSchema } from '../src/modes'

it.each(['cueAgent', 'actionAgent'] as const)('§136 ties %s to one connection revision', (surface) => {
  const s = SettingsSchema.parse({
    agents: [
      {
        kind: 'model',
        id: crypto.randomUUID(),
        model: 'example',
        label: '試験',
        endpoint: agentEdit(undefined, 'model', 'https://api.openai.com', 'synthetic-test-only'),
      },
    ],
  })
  const row = s.agents[0]!
  const grant = grantRoute(row)
  const m = ModeSchema.parse({ ...BUILTIN_MODES.find((m) => m.id === 'conversation'), [surface]: grant })
  expect(routeAgent(s, m, surface)).toBe(row)
  expect(routeAgent(s, m, surface === 'cueAgent' ? 'actionAgent' : 'cueAgent')).toBeUndefined()
  expect(routeAgent({ ...s, privateMode: true }, m, surface)).toBeUndefined()
  expect(routeAgent({ ...s, agents: [] }, m, surface)).toBeUndefined()
  expect(routeAgent({ ...s, agents: [{ ...row, revision: crypto.randomUUID() }] }, m, surface)).toBeUndefined()
  expect(ModeSchema.parse({ ...m, [surface]: { id: row.id } })[surface]).toBeUndefined()
})
