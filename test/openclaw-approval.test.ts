import { expect, it } from 'vitest'
import { boundExec, execOutcome, lookupExec } from '../src/openclaw-approval'

const turn = { agentId: 'main', sessionKey: 'agent:main:g2:test', runId: 'turn1' }
const event = {
  approvalKind: 'exec',
  id: 'operation1',
  createdAtMs: 1000,
  expiresAtMs: 61000,
  request: { ...turn, sessionId: null, command: '資料を確認', host: 'gateway' },
}
const presentation = {
  kind: 'exec',
  agentId: turn.agentId,
  commandText: '資料を確認',
  host: 'gateway',
  allowedDecisions: ['allow-once', 'deny'],
}
const approval = {
  id: event.id,
  createdAtMs: event.createdAtMs,
  expiresAtMs: event.expiresAtMs,
  status: 'pending',
  presentation,
  sourceSessionKey: turn.sessionKey,
  canDecide: true,
}
it.each([
  { agentId: 'other' },
  { sessionKey: 'agent:main:another' },
  { runId: null },
  { runId: 'other' },
  { sessionKey: null },
  { agentId: null },
])('does not bind an unrelated operation %#', (change) => {
  expect(boundExec(turn, { ...event, request: { ...event.request, ...change } }, approval, 2000)).toBeUndefined()
})
it.each([
  { id: 'operation1-suffix' },
  { status: 'allowed' },
  { canDecide: false },
  { sourceSessionKey: 'another' },
  { expiresAtMs: 62000 },
  { createdAtMs: 2000 },
  ...[
    { agentId: 'other' },
    { kind: 'plugin' },
    { commandText: '変更' },
    { allowedDecisions: ['allow-always', 'deny'] },
    { host: 'node' },
  ].map((change) => ({ presentation: { ...presentation, ...change } })),
])('does not bind mismatched approval details %#', (change) => {
  expect(boundExec(turn, event, { ...approval, ...change }, 2000)).toBeUndefined()
})
it('expires exactly at the server deadline', () => {
  expect(boundExec(turn, event, approval, 61000)).toBeUndefined()
  expect(boundExec(turn, event, approval, 2000)).toBeDefined()
})
it.each([
  { canDecide: false },
  { request: { ...event.request, allowedDecisions: ['deny'] } },
  { request: { ...event.request, scope: { kind: 'standing-grant' } } },
  { request: { ...event.request, commandPreview: '短縮' } },
  { request: { ...event.request, nodeId: 'other' } },
])('blocks unsafe source events %#', (change) => {
  expect(boundExec(turn, { ...event, ...change }, approval, 2000)).toBeUndefined()
})
it('requires both levels of reviewer eligibility', () => {
  expect(lookupExec(turn, event, { approval, canDecide: false }, 2000)).toBeUndefined()
  expect(lookupExec(turn, event, { approval: { ...approval, canDecide: false } }, 2000)).toBeUndefined()
  expect(lookupExec(turn, event, { approval }, 2000)).toBeDefined()
})
const fixed = lookupExec(turn, event, { approval }, 2000)!
const terminal = { ...approval, status: 'allowed', decision: 'allow-once', resolvedAtMs: 3000 }
it.each([
  { id: 'operation1-more' },
  { createdAtMs: 1100 },
  { expiresAtMs: 62000 },
  { presentation: { ...presentation, commandText: '変更' } },
  { source: { sessionKey: 'other' } },
  { source: { agentId: 'other' } },
  { resolvedAtMs: 61000 },
  { resolvedAtMs: 999 },
  { decision: 'allow-always' },
  { decision: 'deny' },
  { status: 'denied' },
])('rejects an inconsistent resolution %#', (change) => {
  expect(
    execOutcome(turn, fixed, 'allow-once', { applied: true, approval: { ...terminal, ...change } }),
  ).toBeUndefined()
})
it.each([
  [true, 'allowed', 'allow-once', 'allowed'],
  [false, 'allowed', 'allow-once', 'other-allowed'],
  [false, 'allowed', 'allow-always', 'other-allowed'],
  [false, 'denied', 'deny', 'other-denied'],
  [false, 'expired', undefined, 'expired'],
  [false, 'cancelled', undefined, 'cancelled'],
] as const)('distinguishes a racing decision %#', (applied, status, decision, outcome) => {
  expect(execOutcome(turn, fixed, 'allow-once', { applied, approval: { ...terminal, status, decision } })).toBe(outcome)
})

import { vi } from 'vitest'
import { listenTurn } from '../src/openclaw-approval'

const ack = { status: 'started', runId: turn.runId }
const final = { ...turn, state: 'final', message: '完了' }
function run() {
  const ask = vi.fn(),
    finish = vi.fn(),
    stop = vi.fn()
  const gate = listenTurn(turn, ask, finish, stop)
  const request = (e: unknown = event) => gate.event('exec.approval.requested', e)
  return { gate, request, ask, finish, stop }
}
it('holds an early operation and a raced final until their respective receipts', () => {
  const { gate, request, ask, finish, stop } = run()
  request()
  expect(ask).not.toHaveBeenCalled()
  expect(gate.beginDecision(event.id)).toBe(false)
  gate.admit(ack)
  expect(ask).toHaveBeenCalledExactlyOnceWith(event)
  expect(gate.beginDecision(event.id)).toBe(true)
  expect(gate.beginDecision(event.id)).toBe(false)
  gate.event('exec.approval.resolved', { id: event.id })
  gate.event('chat', final)
  expect(finish).not.toHaveBeenCalled()
  gate.settled()
  expect(finish).toHaveBeenCalledExactlyOnceWith('完了')
  expect(stop).not.toHaveBeenCalled()
})
it.each([
  { ...ack, runId: 'other' },
  { ...ack, status: 'in_flight' },
  { ...ack, interruptedActiveRun: true },
])('never dispatches after invalid admission %#', (response) => {
  const { gate, request, ask, stop } = run()
  request()
  gate.admit(response)
  expect(stop).toHaveBeenCalledOnce()
  expect(ask).not.toHaveBeenCalled()
})
it.each(['resolved', 'final', 'overlap'])('blocks a decision on %s', (why) => {
  const { gate, request, stop } = run()
  gate.admit(ack)
  request()
  if (why === 'resolved') gate.event('exec.approval.resolved', { id: event.id })
  if (why === 'final') gate.event('chat', final)
  if (why === 'overlap') request({ ...event, id: 'another' })
  expect(stop).toHaveBeenCalledOnce()
  expect(gate.beginDecision(event.id)).toBe(false)
})
it('ignores unrelated operations and chat and refuses repeated IDs', () => {
  const { gate, request, ask, stop } = run()
  gate.admit(ack)
  request({ ...event, request: { ...event.request, runId: 'foreign' } })
  gate.event('chat', { ...final, sessionKey: 'foreign' })
  expect(ask).not.toHaveBeenCalled()
  request()
  expect(gate.beginDecision(event.id)).toBe(true)
  gate.settled()
  request()
  expect(ask).toHaveBeenCalledOnce()
  expect(stop).toHaveBeenCalledOnce()
})

import { decideExec, execDisplay } from '../src/openclaw-approval'

it.each([
  { envKeys: ['X'] },
  { systemRunPlan: {} },
  { systemRunBinding: {} },
  { resolvedPath: '***' },
  { cwd: '隠し…' },
  { cwd: '長い  空白' },
  { cwd: '\n次の行' },
  { cwd: '[redacted]' },
  { cwd: '\\u{200b}' },
])('never shows a partial operation %#', (fields) => {
  expect(execDisplay({ ...event, request: { ...event.request, ...fields } }, fixed, () => true)).toBeUndefined()
})
it('shows complete metadata and refuses unsafe glyphs', () => {
  const e = { ...event, request: { ...event.request, cwd: '/work', resolvedPath: '/tool' } }
  expect(execDisplay(e, fixed, () => true)).toContain('作業場所 /work\n実行ファイル /tool\n操作 資料を確認')
  expect(execDisplay(e, fixed, (s) => s !== '/tool')).toBeUndefined()
})
it.each(['once', 'deny', 'expired', 'late', 'boundary', 'elapsed', 'changed', 'stopped', 'race'])(
  'rechecks before %s',
  async (mode) => {
    let now = 2000
    const abort = new AbortController()
    const ask = vi.fn(async () =>
      mode === 'expired' ? ('expired' as const) : mode === 'deny' ? ('deny' as const) : ('once' as const),
    )
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({ approval })
      .mockImplementationOnce(async () => {
        if (mode === 'late') now = 60000
        if (mode === 'boundary') now = 59000
        if (mode === 'elapsed') now = 61000
        if (mode === 'stopped') abort.abort()
        return {
          approval:
            mode === 'changed'
              ? {
                  ...approval,
                  presentation: { ...presentation, allowedDecisions: ['allow-always', 'deny', 'allow-once'] },
                }
              : approval,
        }
      })
      .mockImplementationOnce(async (_, params) => ({
        applied: true,
        approval: {
          ...terminal,
          status: params.decision === 'deny' ? 'denied' : 'allowed',
          decision: params.decision,
          resolvedAtMs: now,
        },
      }))
    const outcome = await decideExec(
      turn,
      event,
      { safe: () => true, ask },
      rpc,
      () => mode !== 'race',
      abort.signal,
      () => now,
    )
    expect(ask).toHaveBeenCalledOnce()
    expect(rpc.mock.calls.slice(0, 2)).toEqual(Array(2).fill(['approval.get', { id: event.id }]))
    if (['changed', 'stopped', 'race', 'elapsed'].includes(mode)) {
      expect(rpc).toHaveBeenCalledTimes(2)
      expect(outcome).toBeUndefined()
    } else {
      expect(rpc).toHaveBeenLastCalledWith('approval.resolve', {
        id: event.id,
        kind: 'exec',
        decision: mode === 'once' ? 'allow-once' : 'deny',
      })
      expect(outcome).toBe(mode === 'once' ? 'allowed' : 'denied')
    }
  },
)

import { assistantText, executeTurn } from '../src/openclaw-approval'

it.each([
  { role: 'user' },
  { stopReason: 'error' },
  { content: [{ type: 'toolCall', text: '操作' }] },
  { content: 'a'.repeat(16001) },
  { content: '' },
])('does not accept incomplete text %#', (patch) => {
  expect(assistantText({ role: 'assistant', content: '本文', ...patch })).toBeUndefined()
})
it.each(['once', 'deny', 'changed', 'duplicate', 'late-final'])(
  'routes a single isolated command and binds RPCs %s',
  async (mode) => {
    let sendEvent!: (event: { event: string; payload: unknown }) => void
    const remove = vi.fn()
    const finish = vi.fn()
    const ask = vi.fn(async () => (mode === 'deny' ? ('deny' as const) : ('once' as const)))
    const signal = new AbortController().signal
    const request = vi.fn(async (method: string, options: unknown) => {
      const params = options as Record<string, string>
      if (method === 'chat.send') {
        const target = { agentId: 'main', sessionKey: params.sessionKey, runId: params.idempotencyKey }
        sendEvent({ event: 'exec.approval.requested', payload: { ...event, request: { ...event.request, ...target } } })
        if (mode === 'duplicate')
          sendEvent({
            event: 'exec.approval.requested',
            payload: { ...event, request: { ...event.request, ...target } },
          })
        return { status: 'started', runId: target.runId }
      }
      const sent = request.mock.calls[0]![1] as Record<string, string>
      const current = { ...approval, sourceSessionKey: sent.sessionKey }
      if (method === 'approval.get')
        return { approval: mode === 'changed' && ask.mock.calls.length ? { ...current, id: 'other' } : current }
      const response = () =>
        sendEvent({
          event: 'chat',
          payload: {
            state: 'final',
            runId: sent.idempotencyKey,
            sessionKey: sent.sessionKey,
            message: { role: 'assistant', content: [{ type: 'text', text: '完了' }] },
          },
        })
      if (mode === 'late-final') setTimeout(response, 0)
      else response()
      return {
        applied: true,
        approval: {
          ...terminal,
          sourceSessionKey: sent.sessionKey,
          status: params.decision === 'deny' ? 'denied' : 'allowed',
          decision: params.decision,
        },
      }
    })
    executeTurn(
      {
        request,
        addEventListener: (fn) => {
          sendEvent = fn
          return remove
        },
      },
      'main',
      '指示',
      { ask, safe: () => true },
      signal,
      () => true,
      () => 2000,
      finish,
    )
    await vi.waitFor(() => expect(finish).toHaveBeenCalledOnce())
    expect(remove).toHaveBeenCalledOnce()
    expect(request.mock.calls[0]![1]).toEqual({
      agentId: 'main',
      sessionKey: expect.stringMatching(/^agent:main:g2:/),
      message: '指示',
      requireIdle: true,
      deliver: false,
      timeoutMs: 90000,
      idempotencyKey: expect.any(String),
    })
    if (mode === 'duplicate' || mode === 'changed') {
      expect(finish.mock.calls[0]![0]).toBeUndefined()
      expect(request.mock.calls.some((c) => c[0] === 'approval.resolve')).toBe(false)
    } else {
      expect(request.mock.calls.map((c) => c[0])).toEqual([
        'chat.send',
        'approval.get',
        'approval.get',
        'approval.resolve',
      ])
      expect(finish.mock.calls[0]![0]).toBe((mode === 'deny' ? '許可 0件　拒否 1件' : '許可 1件　拒否 0件') + '\n完了')
    }
  },
)
it.each(['gateway.suspension', 'shutdown'])('does not let %s defer a pending decision', (eventName) => {
  const { request, gate, stop } = run()
  gate.admit(ack)
  request()
  gate.event(eventName, { phase: 'draining' })
  expect(gate.beginDecision(event.id)).toBe(false)
  expect(stop).toHaveBeenCalledOnce()
})
it.each([{ state: 'aborted' }, { state: 'error' }, { state: 'final', yielded: true }])(
  'cancels review on interrupted chat %#',
  (state) => {
    const { request, gate, stop } = run()
    gate.admit(ack)
    request()
    gate.event('chat', { ...turn, ...state })
    expect(gate.beginDecision(event.id)).toBe(false)
    expect(stop).toHaveBeenCalledOnce()
  },
)
it('rejects mismatched decision sets even if both contain allow-once and deny', () => {
  expect(
    boundExec(
      turn,
      { ...event, request: { ...event.request, allowedDecisions: ['allow-once', 'deny'] } },
      { ...approval, presentation: { ...presentation, allowedDecisions: ['allow-once', 'deny', 'allow-always'] } },
      2000,
    ),
  ).toBeUndefined()
})
it('supports ordinary approvals when the optional participation flags are omitted', () => {
  const { canDecide, ...standard } = approval
  expect(lookupExec(turn, event, { approval: standard }, 2000)).toBeDefined()
  expect(lookupExec(turn, event, { approval: standard, canDecide: false }, 2000)).toBeUndefined()
})
it('does not treat a truncated chat final as completion', () => {
  const { gate, finish, stop } = run()
  gate.admit(ack)
  gate.event('chat', { ...final, stopReason: 'length' })
  expect(finish).not.toHaveBeenCalled()
  expect(stop).toHaveBeenCalledOnce()
})
it('shows spaces explicitly and rejects a literal marker', () => {
  const command = '確認 /資料一覧 次の項目'
  const e = { ...event, request: { ...event.request, command } }
  const current = { ...fixed, presentation: { ...fixed.presentation, commandText: command } }
  expect(execDisplay(e, current, () => true)).toContain('確認[空白]/資料一覧[空白]次の項目')
  const literal = command.replaceAll(' ', '[空白]')
  expect(
    execDisplay(
      { ...event, request: { ...event.request, command: literal } },
      { ...fixed, presentation: { ...fixed.presentation, commandText: literal } },
      () => true,
    ),
  ).toBeUndefined()
})

it.each(['next', 'overlap', 'foreign', 'replay', 'third', 'closed', 'final', 'shutdown'])(
  'holds sequential requests until the receipt and rejects races: %s',
  (scenario) => {
    const { gate, request, ask, stop, finish } = run()
    gate.admit(ack)
    request()
    expect(gate.beginDecision(event.id)).toBe(true)
    const next = { ...event, id: 'second' }
    if (scenario !== 'overlap')
      gate.event('exec.approval.resolved', { id: scenario === 'foreign' ? 'foreign' : event.id })
    request(scenario === 'replay' ? event : next)
    if (scenario === 'third') request({ ...event, id: 'third' })
    if (scenario === 'closed') gate.event('exec.approval.resolved', { id: next.id })
    if (scenario === 'final') gate.event('chat', final)
    if (scenario === 'shutdown') gate.event('shutdown', {})
    expect(ask).toHaveBeenCalledOnce()
    expect(gate.beginDecision(next.id)).toBe(false)
    gate.settled()
    if (scenario === 'next') {
      expect(stop).not.toHaveBeenCalled()
      expect(ask).toHaveBeenCalledTimes(2)
      expect(ask).toHaveBeenLastCalledWith(next)
      expect(gate.beginDecision(next.id)).toBe(true)
      gate.settled()
      gate.event('chat', final)
      expect(finish).toHaveBeenCalledExactlyOnceWith('完了')
    } else {
      expect(stop).toHaveBeenCalledOnce()
      expect(ask).toHaveBeenCalledOnce()
      expect(finish).not.toHaveBeenCalled()
    }
  },
)
