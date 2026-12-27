import { z } from 'zod'

const id = z
  .string()
  .min(1)
  .max(256)
  .refine((s) => s.trim() === s)
const decisions = z
  .array(z.enum(['allow-once', 'allow-always', 'deny']))
  .max(3)
  .refine((a) => new Set(a).size === a.length && a.includes('allow-once') && a.includes('deny'))
const stamp = z.object({
  id,
  createdAtMs: z.int().nonnegative(),
  expiresAtMs: z.int().positive(),
  canDecide: z.literal(true).optional(),
})
const shared = z.object({
  agentId: id,
  host: id,
  nodeId: id.nullish(),
  warningText: z.string().nullish(),
  commandPreview: z.string().nullish(),
  scope: z.null().optional(),
})
const requested = stamp.extend({
  approvalKind: z.literal('exec'),
  request: shared.extend({
    runId: id,
    sessionKey: id,
    command: z.string().min(1).max(500),
    cwd: id.nullish(),
    resolvedPath: id.nullish(),
    envKeys: z.tuple([]).nullish(),
    systemRunPlan: z.null().optional(),
    systemRunBinding: z.null().optional(),
    streamProposal: z.never().optional(),
    allowedDecisions: decisions.optional(),
    turnActor: z.never().optional(),
  }),
})
const pending = stamp.extend({
  status: z.literal('pending'),
  sourceSessionKey: id.optional(),
  turnActor: z.never().optional(),
  presentation: shared.extend({
    kind: z.literal('exec'),
    commandText: z.string(),
    allowedDecisions: decisions,
    streamProposal: z.never().optional(),
  }),
})
type Turn = { agentId: string; sessionKey: string; runId: string }
export function boundExec(turn: Turn, event: unknown, approval: unknown, now: number) {
  const e = requested.safeParse(event),
    a = pending.safeParse(approval)
  if (!e.success || !a.success || !Number.isFinite(now)) return
  const r = e.data.request,
    p = a.data.presentation
  if (
    r.agentId !== turn.agentId ||
    r.runId !== turn.runId ||
    r.sessionKey !== turn.sessionKey ||
    (a.data.sourceSessionKey !== undefined && a.data.sourceSessionKey !== turn.sessionKey) ||
    e.data.id !== a.data.id ||
    e.data.createdAtMs !== a.data.createdAtMs ||
    e.data.expiresAtMs !== a.data.expiresAtMs ||
    now < e.data.createdAtMs ||
    now >= e.data.expiresAtMs ||
    (r.allowedDecisions &&
      (r.allowedDecisions.length !== p.allowedDecisions.length ||
        r.allowedDecisions.some((d) => !p.allowedDecisions.includes(d)))) ||
    r.agentId !== p.agentId ||
    r.host !== p.host ||
    (r.nodeId ?? null) !== (p.nodeId ?? null) ||
    (r.warningText ?? null) !== (p.warningText ?? null) ||
    r.command !== p.commandText ||
    (r.commandPreview && r.commandPreview !== r.command) ||
    (p.commandPreview && p.commandPreview !== p.commandText)
  )
    return
  return a.data
}

const lookup = z.object({ approval: pending, canDecide: z.literal(true).optional() })
const resolution = z.object({
  applied: z.boolean(),
  approval: stamp.extend({
    presentation: pending.shape.presentation,
    turnActor: z.never().optional(),
    source: z.object({ sessionKey: id.optional(), agentId: id.optional() }).optional(),
    resolvedAtMs: z.int().nonnegative(),
    status: z.enum(['allowed', 'denied', 'cancelled', 'expired']),
    decision: z.enum(['allow-once', 'allow-always', 'deny']).optional(),
  }),
})
export function lookupExec(turn: Turn, event: unknown, response: unknown, now: number) {
  const result = lookup.safeParse(response)
  return result.success ? boundExec(turn, event, result.data.approval, now) : undefined
}
export function execOutcome(
  turn: Turn,
  original: z.infer<typeof pending>,
  choice: 'allow-once' | 'deny',
  response: unknown,
) {
  const result = resolution.safeParse(response)
  if (!result.success) return
  const { applied, approval: a } = result.data
  if (
    a.id !== original.id ||
    a.createdAtMs !== original.createdAtMs ||
    a.expiresAtMs !== original.expiresAtMs ||
    a.resolvedAtMs < a.createdAtMs ||
    JSON.stringify(a.presentation) !== JSON.stringify(original.presentation) ||
    (a.source?.sessionKey !== undefined && a.source.sessionKey !== turn.sessionKey) ||
    (a.source?.agentId !== undefined && a.source.agentId !== turn.agentId)
  )
    return
  if (a.status === 'cancelled' || a.status === 'expired')
    return !applied && a.decision === undefined ? a.status : undefined
  if (a.status === 'allowed' ? a.decision !== 'allow-once' && a.decision !== 'allow-always' : a.decision !== 'deny')
    return
  if (!applied) return a.status === 'denied' ? 'other-denied' : 'other-allowed'
  if (a.decision !== choice || a.resolvedAtMs >= a.expiresAtMs) return
  return a.status
}

const admitted = z.object({ status: z.literal('started'), runId: id, interruptedActiveRun: z.never().optional() })
const chat = z.object({
  runId: id,
  sessionKey: id,
  agentId: id.optional(),
  state: z.enum(['final', 'aborted', 'error']),
  message: z.unknown().optional(),
  yielded: z.boolean().optional(),
  stopReason: z.string().optional(),
})
const candidate = z.object({ id, request: z.object({ agentId: id, sessionKey: id, runId: id }) })
export function listenTurn(
  turn: Turn,
  onRequest: (event: unknown) => void,
  onFinal: (message: unknown) => void,
  fail: () => void,
) {
  let started = false,
    done = false
  let deciding: string | undefined
  let operation: { id: string; event: unknown } | undefined
  let final: z.infer<typeof chat> | undefined
  const seen = new Set<string>()
  function stop() {
    if (done) return
    done = true
    fail()
  }
  function dispatch() {
    if (done || !started || deciding) return
    if (operation) {
      onRequest(operation.event)
    } else if (final) {
      done = true
      onFinal(final.message)
    }
  }
  return {
    admit(value: unknown) {
      const ack = admitted.safeParse(value)
      if (started || !ack.success || ack.data.runId !== turn.runId) return stop()
      started = true
      dispatch()
    },
    beginDecision(operationId: string) {
      if (done || deciding || !started || operation?.id !== operationId) return false
      deciding = operationId
      return true
    },
    settled() {
      if (!deciding) return stop()
      if (operation?.id === deciding) operation = undefined
      deciding = undefined
      dispatch()
    },
    event(name: string, payload: unknown) {
      if (done) return
      if (name === 'shutdown' || name === 'gateway.suspension') return stop()
      if (name === 'exec.approval.requested') {
        const item = candidate.safeParse(payload)
        if (!item.success) return
        const r = item.data.request
        if (r.agentId !== turn.agentId || r.sessionKey !== turn.sessionKey || r.runId !== turn.runId) return
        if (operation || final || seen.size >= 5 || seen.has(item.data.id)) return stop()
        seen.add(item.data.id)
        operation = { id: item.data.id, event: payload }
        dispatch()
      } else if (name === 'exec.approval.resolved' && operation) {
        if (z.object({ id: z.literal(operation.id) }).safeParse(payload).success) {
          if (operation.id !== deciding) return stop()
          // Free the request slot, but gate dispatch on the validated RPC receipt.
          operation = undefined
        }
      } else if (name === 'chat') {
        const item = chat.safeParse(payload)
        if (!item.success) return
        const m = item.data
        if (m.runId !== turn.runId || m.sessionKey !== turn.sessionKey) return
        if (
          (m.agentId !== undefined && m.agentId !== turn.agentId) ||
          m.state !== 'final' ||
          m.yielded ||
          (m.stopReason !== undefined && m.stopReason !== 'stop') ||
          (operation && operation.id !== deciding) ||
          final
        )
          return stop()
        final = m
        dispatch()
      }
    },
  }
}

export function execDisplay(event: unknown, snapshot: z.infer<typeof pending>, safe: (v: string) => boolean) {
  const parsed = requested.safeParse(event)
  if (!parsed.success) return
  const r = parsed.data.request,
    p = snapshot.presentation
  if (r.host !== 'gateway' || r.nodeId != null || p.host !== r.host || p.commandText !== r.command) return
  const info = [
    ['実行先', 'ゲートウェイ'],
    ['エージェント', p.agentId],
    ['作業場所', r.cwd],
    ['実行ファイル', r.resolvedPath],
    ['注意', p.warningText],
    ['操作', p.commandText],
  ] as const
  const lines: string[] = []
  for (const [name, value] of info) {
    if (value == null) continue
    if (
      !value ||
      value !== value.trim() ||
      /[\p{C}]|\s{2}|\.{3}|…|\*{3}|\[redacted\]|\\u\{/iu.test(value) ||
      value.includes('[空白]') ||
      /[^\S ]/u.test(value) ||
      !safe(value)
    )
      return
    const visible = value.replaceAll(' ', '[空白]')
    if (!safe(visible)) return
    lines.push(name + ' ' + visible)
  }
  const text = lines.join('\n')
  if (text.length <= 1800) return text
}

type ExecRpc = (
  method: 'approval.get' | 'approval.resolve',
  params: { id: string; kind?: 'exec'; decision?: 'allow-once' | 'deny' },
) => Promise<unknown>
export async function decideExec(
  turn: Turn,
  event: unknown,
  review: {
    safe: (value: string) => boolean
    ask: (text: string, deadline: number, signal: AbortSignal) => Promise<'once' | 'deny' | 'expired'>
  },
  rpc: ExecRpc,
  begin: (id: string) => boolean,
  signal: AbortSignal,
  serverNow: () => number,
) {
  const input = requested.safeParse(event)
  if (!input.success || signal.aborted) return
  const id = input.data.id
  const lookup = async () => lookupExec(turn, event, await rpc('approval.get', { id }), serverNow())
  const original = await lookup()
  if (!original || signal.aborted) return
  const text = execDisplay(event, original, review.safe)
  if (!text) return
  const until = performance.now() + Math.min(30000, original.expiresAtMs - serverNow() - 2000)
  const choice = until <= performance.now() ? 'expired' : await review.ask(text, until, signal)
  if (signal.aborted) return
  const refreshed = await lookup()
  if (!refreshed || signal.aborted || JSON.stringify(refreshed) !== JSON.stringify(original) || !begin(id)) return
  const decision =
    choice === 'once' && performance.now() < until && serverNow() < original.expiresAtMs - 2000 ? 'allow-once' : 'deny'
  return execOutcome(turn, original, decision, await rpc('approval.resolve', { id, kind: 'exec', decision }))
}

const answer = z.object({
  role: z.literal('assistant'),
  content: z.union([
    z.string(),
    z
      .array(z.object({ type: z.literal('text'), text: z.string() }))
      .min(1)
      .max(100),
  ]),
  stopReason: z.literal('stop').optional(),
  errorMessage: z.never().optional(),
})
export function assistantText(message: unknown) {
  const result = answer.safeParse(message)
  if (!result.success) return
  const { content } = result.data
  const text = typeof content === 'string' ? content : content.map((item) => item.text).join('')
  return text.trim() && text.length <= 16000 ? text : undefined
}

type Port = {
  request: (method: string, params: unknown, options: { timeoutMs: number; signal: AbortSignal }) => Promise<unknown>
  addEventListener: (listener: (event: { event: string; payload?: unknown }) => void) => () => void
}
export function executeTurn(
  port: Port,
  agentId: string,
  message: string,
  review: Parameters<typeof decideExec>[2],
  signal: AbortSignal,
  valid: () => boolean,
  serverNow: () => number,
  finish: (answer: string | undefined, issue?: string) => void,
) {
  const turn = { agentId, sessionKey: 'agent:' + agentId + ':g2:' + crypto.randomUUID(), runId: crypto.randomUUID() }
  let stopped = false,
    allowed = 0,
    denied = 0
  const active = () => !stopped && !signal.aborted && valid()
  const rpc = (method: string, params: unknown) => {
    if (!active()) throw Error()
    return port.request(method, params, { timeoutMs: 10000, signal })
  }
  const halt = (text?: string, issue?: string) => {
    if (stopped) return
    stopped = true
    remove()
    finish(text, issue)
  }
  const fail = () => halt()
  const gate = listenTurn(
    turn,
    (event) => {
      void decideExec(turn, event, review, rpc, gate.beginDecision, signal, serverNow)
        .then((result) => {
          if (!active()) return fail()
          switch (result) {
            case 'allowed':
              allowed++
              break
            case 'denied':
              denied++
              break
            case 'other-allowed':
              return halt(undefined, '別の操作で許可済みです。接続先を確認してください。')
            case 'other-denied':
              return halt(undefined, '別の操作で拒否済みです。接続先を確認してください。')
            case 'expired':
              return halt(undefined, '承認期限が切れました。接続先を確認してください。')
            case 'cancelled':
              return halt(undefined, '承認要求は取り消されました。接続先を確認してください。')
            default:
              return fail()
          }
          gate.settled()
        })
        .catch(fail)
    },
    (message) => {
      const text = assistantText(message)
      if (!text || !active()) return fail()
      halt((allowed + denied ? '許可 ' + allowed + '件　拒否 ' + denied + '件\n' : '') + text)
    },
    fail,
  )
  const remove = port.addEventListener((e) => {
    if (active()) gate.event(e.event, e.payload)
    else fail()
  })
  try {
    void rpc('chat.send', {
      sessionKey: turn.sessionKey,
      agentId,
      requireIdle: true,
      deliver: false,
      message,
      idempotencyKey: turn.runId,
      timeoutMs: 90000,
    })
      .then((ack) => {
        if (active()) gate.admit(ack)
        else fail()
      })
      .catch(fail)
  } catch {
    fail()
  }
}
