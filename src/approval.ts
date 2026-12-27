import { z } from 'zod'

const id = z
  .string()
  .min(1)
  .max(256)
  .refine((v) => v === v.trim())
const generation = z.int().nonnegative()
const field = z.string().max(500)
const mounts = { device: '端末全体', host: 'ホスト全体', listed: '次の場所', unknown: '不明' }
const network = { unrestricted: '制限なし', on: '有効', off: '無効', unknown: '不明' }
const source = z.enum(['configured', 'unknown'])
const boundary = z
  .strictObject({
    host: z.enum(['tool_host', 'device']),
    availability: z.enum(['verified', 'configured']),
    mounts: z.strictObject({
      scope: z.enum(['device', 'host', 'listed', 'unknown']),
      source,
      paths: z.array(field.min(1)).min(1).max(10).optional(),
    }),
    network: z.strictObject({ policy: z.enum(['unrestricted', 'on', 'off', 'unknown']), source }),
  })
  .refine((b) => (b.mounts.scope === 'listed') === (b.mounts.paths !== undefined))
const prompt = z
  .strictObject({
    kind: z.literal('approval'),
    prompt_id: id,
    execution_generation: generation,
    command: field.min(1),
    description: field.min(1),
    why: field.optional(),
    runs_on: field.optional(),
    boundary: boundary.optional(),
    choices: z
      .array(z.string())
      .max(8)
      .refine((a) => a.includes('deny') && a.includes('once')),
    timeout_s: z.number().positive().optional(),
    created_at: z.number().positive(),
    deadline_at: z.number().positive(),
    remaining_s: z.number().positive(),
  })
  .refine((c) => c.deadline_at > c.created_at)
export const pendingApproval = z
  .object({
    run_id: id,
    status: z.literal('waiting_for_approval'),
    session_id: id,
    admission_id: id,
    execution_generation: generation,
    pending_controls: z.tuple([prompt]),
  })
  .refine((v) => v.execution_generation === v.pending_controls[0].execution_generation)

export type Choice = 'once' | 'deny'
type Decision = { choice: Choice; request_id: string; execution_generation: number }
type Pending = z.infer<typeof pendingApproval>
function identity(v: Pending) {
  // Zod normalizes property order. Only the countdown may change on refresh.
  return JSON.stringify({ ...v, pending_controls: [{ ...v.pending_controls[0], remaining_s: undefined }] })
}
export function approvalDecision(
  snapshot: unknown,
  refresh: () => Promise<unknown>,
  post: (body: Decision) => Promise<void>,
  active: () => boolean,
) {
  const original = pendingApproval.parse(snapshot)
  const fixed = identity(original)
  const request_id = original.pending_controls[0].prompt_id
  let consumed = false
  return async (choice: Choice) => {
    if (consumed) return false
    consumed = true
    const latest = pendingApproval.safeParse(await refresh())
    if (!latest.success || identity(latest.data) !== fixed) return false
    if (!active()) choice = 'deny'
    await post({ choice, request_id, execution_generation: original.execution_generation })
    return choice
  }
}

export function reviewable(runId: string, event: unknown, status: unknown, safe: (field: string) => boolean) {
  const result = pendingApproval.safeParse(status)
  const request = z
    .object({
      session_id: id.optional(),
      admission_id: id.optional(),
      event: z.literal('approval.request'),
      run_id: id,
      prompt_id: id,
      execution_generation: generation,
    })
    .safeParse(event)
  if (!result.success || !request.success) return
  const run = result.data
  const c = run.pending_controls[0]
  if (
    (request.data.session_id !== undefined && request.data.session_id !== run.session_id) ||
    (request.data.admission_id !== undefined && request.data.admission_id !== run.admission_id) ||
    runId !== run.run_id ||
    runId !== request.data.run_id ||
    c.prompt_id !== request.data.prompt_id ||
    c.execution_generation !== request.data.execution_generation
  )
    return
  const b = c.boundary
  const paths = b?.mounts.paths ?? []
  const fields = [c.description, c.why, c.runs_on, c.command, ...paths].filter((v): v is string => !!v)
  if (
    !c.command.trim() ||
    fields.some((v) => !safe(v) || v !== v.trim() || /[\p{C}]|\s{2}|\.{3}|…|\*{3}|\[redacted\]/iu.test(v))
  )
    return
  const text = [
    c.description && '概要 ' + c.description,
    c.why && '理由 ' + c.why,
    c.runs_on && '実行先 ' + c.runs_on,
    b &&
      '対象 ' +
        (b.host === 'device' ? '端末' : 'ツールのホスト') +
        ' ' +
        (b.availability === 'verified' ? '確認済み' : '設定値'),
    b && 'ファイル ' + mounts[b.mounts.scope],
    ...paths.map((path) => '場所 ' + path),
    b && '通信 ' + network[b.network.policy],
    '操作 ' + c.command,
  ]
    .filter(Boolean)
    .join('\n')
  if (text.length > 1800) return
  return { run, text, seconds: Math.min(30, c.remaining_s, c.deadline_at - c.created_at) }
}
