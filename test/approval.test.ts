import { expect, it, vi } from 'vitest'
import { approvalDecision, reviewable } from '../src/approval'

const control = {
  kind: 'approval',
  prompt_id: 'first',
  execution_generation: 3,
  description: '資料を確認',
  command: '資料の件数を確認',
  choices: ['once', 'deny'],
  created_at: 1800000000,
  deadline_at: 1800000060,
  remaining_s: 55,
}
const current = {
  run_id: 'run_example',
  status: 'waiting_for_approval',
  session_id: 'example',
  admission_id: 'a',
  execution_generation: 3,
  pending_controls: [control],
}

it.each([
  { ...current, run_id: 'run_other' },
  { ...current, session_id: 'other' },
  { ...current, admission_id: 'other' },
  { ...current, execution_generation: 4 },
  { ...current, status: 'completed' },
  { ...current, pending_controls: [] },
  { ...current, pending_controls: [control, control] },
  ...[
    { prompt_id: 'other' },
    { kind: 'clarify' },
    { description: '別の操作' },
    { command: '他の資料を確認' },
    { runs_on: 'other' },
    { remaining_s: 0 },
    { choices: ['deny'] },
    { deadline_at: 1800000090 },
    { execution_generation: 4 },
  ].map((change) => ({ ...current, pending_controls: [{ ...control, ...change }] })),
])('§123 never authorizes a replacement or ambiguous prompt %#', async (latest) => {
  const post = vi.fn()
  await approvalDecision(
    current,
    async () => latest,
    post,
    () => true,
  )('once')
  expect(post).not.toHaveBeenCalled()
})
it('§123 checks the deadline again after reloading', async () => {
  const post = vi.fn()
  let active = true
  await approvalDecision(
    current,
    async () => {
      active = false
      return current
    },
    post,
    () => active,
  )('once')
  expect(post).toHaveBeenCalledWith(expect.objectContaining({ choice: 'deny' }))
})
it.each(['once', 'deny'] as const)('§123 sends only one scoped choice %s despite simultaneous taps', async (choice) => {
  const post = vi.fn()
  const decide = approvalDecision(
    current,
    async () => ({ ...current, pending_controls: [{ ...control, remaining_s: 48 }] }),
    post,
    () => true,
  )
  await Promise.all([decide(choice), decide('once')])
  expect(post.mock.calls).toEqual([[{ request_id: 'first', execution_generation: 3, choice }]])
})
const event = {
  event: 'approval.request',
  run_id: current.run_id,
  prompt_id: control.prompt_id,
  execution_generation: 3,
}
it.each([
  { session_id: 'other' },
  { admission_id: 'other' },
  { event: 'message.delta' },
  { run_id: 'run_foreign' },
  { prompt_id: 'other' },
  { execution_generation: 4 },
])('§123 binds stream to status %#', (change) => {
  expect(reviewable(current.run_id, { ...event, ...change }, current, () => true)).toBeUndefined()
})
it.each([
  { description: '' },
  {
    boundary: {
      host: 'tool_host',
      availability: 'verified',
      mounts: { scope: 'listed', source: 'configured', paths: [] },
      network: { policy: 'off', source: 'configured' },
    },
  },
  { command: '資料…' },
  { command: '資料  を確認' },
  { command: '対象 [redacted]' },
  { command: '秘密' },
  { jobs: [] },
  { remaining_s: 0 },
  { choices: ['session', 'deny'] },
])('§123 hides incomplete or unsafe requests %#', (change) => {
  expect(
    reviewable(
      current.run_id,
      event,
      { ...current, pending_controls: [{ ...control, ...change }] },
      (s) => s !== '秘密',
    ),
  ).toBeUndefined()
})
it('§123 displays the status text and caps the review time', () => {
  expect(reviewable(current.run_id, event, current, () => true)).toMatchObject({
    seconds: 30,
    text: '概要 資料を確認\n操作 資料の件数を確認',
  })
})

import OpenAI from 'openai'
import { runWithReview } from '../src/runs'

it.each(['once', 'deny', 'expired', 'replacement', 'replay', 'foreign', 'stale', 'wrongAdmission'])(
  '§123 handles a complete sequence %s',
  async (mode) => {
    const run_id = 'run_' + 'a'.repeat(32)
    const client = new OpenAI({
      baseURL: 'https://example.invalid/v1',
      apiKey: 'synthetic-key',
      logLevel: 'off',
      dangerouslyAllowBrowser: true,
    })
    const status = { ...current, run_id }
    const events = [
      { ...event, run_id: mode === 'foreign' ? 'other' : run_id },
      { event: 'run.completed', run_id, output: '完了', completed: true, interrupted: false, partial: false },
    ]
    const stream = new TransformStream<Uint8Array, Uint8Array>()
    const writer = stream.writable.getWriter()
    const emit = (e: unknown) => writer.write(new TextEncoder().encode('data: ' + JSON.stringify(e) + '\n\n'))
    void emit(events[0]).catch(() => {})
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json(
          {
            run_id,
            status: 'started',
            admission_id: mode === 'wrongAdmission' ? 'foreign' : 'a',
            replayed: mode === 'replay',
          },
          { status: 202 },
        ),
      )
      .mockResolvedValueOnce(new Response(stream.readable))
      .mockResolvedValueOnce(Response.json(status))
      .mockResolvedValueOnce(Response.json(mode === 'replacement' ? { ...status, admission_id: 'other' } : status))
      .mockImplementationOnce(async () => {
        void emit(events[1]).catch(() => {})
        return Response.json({ run_id, prompt_id: 'first', status: mode === 'stale' ? 'already_resolved' : 'resolved' })
      })
    const ask = vi.fn(async () =>
      mode === 'expired' ? ('expired' as const) : mode === 'deny' ? ('deny' as const) : ('once' as const),
    )
    const display = vi.fn()
    const result = runWithReview(
      client,
      '確認',
      { safe: () => true, ask },
      send,
      () => {},
      new AbortController().signal,
      display,
    )
    if (['replay', 'foreign', 'stale', 'replacement', 'wrongAdmission'].includes(mode))
      await expect(result).rejects.toThrow()
    else if (mode === 'once') await expect(result).resolves.toBeNull()
    else await expect(result).resolves.toBeTruthy()
    void writer.close().catch(() => {})
    expect(ask).toHaveBeenCalledTimes(['foreign', 'replay', 'wrongAdmission'].includes(mode) ? 0 : 1)
    expect(display).toHaveBeenCalledTimes(mode === 'once' ? 1 : 0)
    const posts = send.mock.calls.filter(([url]) => String(url).endsWith('/approval'))
    expect(posts).toHaveLength(['once', 'deny', 'expired', 'stale'].includes(mode) ? 1 : 0)
    if (posts.length)
      expect(JSON.parse(String(posts[0]![1]?.body))).toEqual({
        choice: mode === 'expired' || mode === 'deny' ? 'deny' : 'once',
        execution_generation: 3,
        request_id: 'first',
      })
  },
)
it('§123 shows the execution boundary and refuses a change in network permissions', async () => {
  const boundary = {
    host: 'tool_host',
    availability: 'verified',
    mounts: { scope: 'host', source: 'configured' },
    network: { policy: 'unrestricted', source: 'configured' },
  }
  const task = { ...control, runs_on: 'local', boundary }
  const original = { ...current, pending_controls: [task] }
  const request = reviewable(current.run_id, event, original, () => true)
  expect(request?.text).toContain('通信 制限なし')
  expect(request?.text).toContain('ファイル ホスト全体')
  const post = vi.fn()
  await approvalDecision(
    original,
    async () => ({
      ...original,
      pending_controls: [{ ...task, boundary: { ...boundary, network: { ...boundary.network, policy: 'off' } } }],
    }),
    post,
    () => true,
  )('once')
  expect(post).not.toHaveBeenCalled()
})
it.each(['session_id', 'admission_id', 'execution_generation', 'same'] as const)(
  '§123 retains the first identity across prompts without admission metadata %s',
  async (field) => {
    const run_id = 'run_' + 'c'.repeat(32)
    const first = { ...current, run_id }
    const second = { ...first, pending_controls: [{ ...control, prompt_id: 'second' }] }
    if (field === 'execution_generation')
      second.pending_controls[0]!.execution_generation = ++second.execution_generation
    else if (field !== 'same') second[field] = 'changed'
    const channel = new TransformStream<Uint8Array, Uint8Array>()
    const writer = channel.writable.getWriter()
    const emit = (data: unknown) =>
      void writer.write(new TextEncoder().encode('data: ' + JSON.stringify(data) + '\n\n')).catch(() => {})
    emit({ ...event, run_id })
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ run_id, replayed: false, status: 'started' }, { status: 202 }))
      .mockResolvedValueOnce(new Response(channel.readable))
      .mockResolvedValueOnce(Response.json(first))
      .mockResolvedValueOnce(Response.json(first))
      .mockImplementationOnce(async () => {
        emit({ ...event, run_id, prompt_id: 'second', execution_generation: second.execution_generation })
        return Response.json({ run_id, prompt_id: 'first', status: 'resolved' })
      })
      .mockResolvedValueOnce(Response.json(second))
      .mockResolvedValueOnce(Response.json(second))
      .mockImplementationOnce(async () => {
        emit({ event: 'run.completed', run_id, output: '完了', completed: true, partial: false, interrupted: false })
        return Response.json({ run_id, prompt_id: 'second', status: 'resolved' })
      })
    const client = new OpenAI({
      apiKey: 'synthetic-key',
      baseURL: 'https://example.invalid/v1',
      dangerouslyAllowBrowser: true,
      logLevel: 'off',
    })
    const ask = vi.fn(async () => 'once' as const)
    const result = runWithReview(
      client,
      '確認',
      { safe: () => true, ask },
      send,
      () => {},
      new AbortController().signal,
      vi.fn(),
    )
    if (field === 'same') await expect(result).resolves.toBeNull()
    else await expect(result).rejects.toThrow()
    expect(ask).toHaveBeenCalledTimes(field === 'same' ? 2 : 1)
    expect(send.mock.calls.filter(([url]) => String(url).endsWith('/approval'))).toHaveLength(field === 'same' ? 2 : 1)
    void writer.close().catch(() => {})
  },
)
