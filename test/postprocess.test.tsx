// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import {
  acknowledgeSpeakers,
  deleteAllData,
  deleteSession,
  finalizeSession,
  renameSession,
  saveTranscript,
  usageOn,
} from '../src/db'
import { processSession, stopAutomatic } from '../src/postprocess'
import { speakerWarnings } from '../src/transcript/review'
import { StubTransport, session } from './helpers/lifecycle'
import { harness } from './helpers/ui'

const result = JSON.stringify({
  points: [{ kind: 'overview', text: '提出は木曜。', sources: [{ turn: 1, quote: '木曜' }] }],
})
const support = JSON.stringify({ verdicts: [{ point: 1, result: 'supported' }] })
async function setup(enabled = true) {
  const { db, store } = await harness()
  await db.sessions.add({ ...session('s'), title: '所有者の題名' })
  await db.segments.add({ sessionId: 's', at: 100, text: '提出は木曜', speaker: 'self' })
  await finalizeSession(db, 's', 300, undefined, { id: 'job', sessionCap: 10, destination: enabled ? 'a' : undefined })
  const transport = new StubTransport()
  transport.replies.push(result, support)
  const destination = { summaryDestination: vi.fn(() => 'a'), verifyDestination: vi.fn(async () => true) }
  const refresh = vi.fn()
  const abort = new AbortController()
  const savingAI = vi.fn(() => false)
  const online = vi.fn(() => true)
  const now = vi.fn(() => 400)
  const run = () =>
    processSession(
      {
        db,
        transport,
        destination,
        launch: 'current',
        refresh,
        online,
        getSettings: () => store.get().settings,
        savingAI,
        now,
      },
      's',
      abort.signal,
    )
  return {
    run,
    savingAI,
    now,
    store,
    db,
    transport,
    destination,
    refresh,
    online,
    abort,
    post: async () => (await db.sessions.get('s'))?.post,
    count: async () => (await usageOn(db, 400)).llmCalls,
  }
}
it('publishes exactly once with a separately labelled title and atomic reservations', async () => {
  const { run, db, post, count, transport } = await setup()
  await db.places.add({ sessionId: 's', version: 'v', kind: 'label', label: '地点テスト限定' })
  await Promise.all([run(), run()])
  expect(JSON.stringify(transport.calls)).not.toContain('地点テスト限定')
  await run()
  expect(await post()).toMatchObject({ phase: 'done', spent: 2, total: 2, title: '提出は木曜' })
  expect((await db.sessions.get('s'))?.title).toBe('所有者の題名')
  expect(await db.recaps.get('s')).toBeDefined()
  expect(await count()).toBe(2)
  expect(transport.calls).toHaveLength(2)
})
it.each(['local', 'provider', 'unverified', 'manual'] as const)('uses no slot for %s', async (reason) => {
  const { run, db, post, count, destination, transport } = await setup(reason !== 'local')
  if (reason === 'provider') destination.summaryDestination.mockReturnValue('b')
  if (reason === 'unverified') destination.verifyDestination.mockResolvedValue(false)
  if (reason === 'manual') await stopAutomatic(db, 's')
  await run()
  if (reason === 'local') expect((await post())?.message).toContain('モード')
  expect(await post()).toMatchObject({ phase: reason === 'local' ? 'local' : 'stopped', spent: 0 })
  expect(await count()).toBe(0)
  expect(transport.calls).toHaveLength(0)
})
it('recovers a dispatched job without sending anything again', async () => {
  const { run, db, post, transport } = await setup()
  await db.sessions.update('s', { 'post.phase': 'sending', 'post.spent': 1 })
  await run()
  expect(await post()).toMatchObject({ phase: 'stopped', spent: 1 })
  expect(transport.calls).toHaveLength(0)
})
it.each(['provider', 'manual', 'delete', 'exit'] as const)(
  'keeps the reservation on %s and never replays',
  async (reason) => {
    const { run, db, post, count, transport, destination, abort } = await setup()
    vi.spyOn(transport, 'complete').mockImplementation(async () => {
      expect(await post()).toMatchObject({ phase: 'sending', spent: 1 })
      if (reason === 'provider') destination.summaryDestination.mockReturnValue('b')
      if (reason === 'manual') await stopAutomatic(db, 's', '手動')
      if (reason === 'delete') await deleteSession(db, 's')
      if (reason === 'exit') abort.abort()
      return result
    })
    await run()
    await run()
    if (reason === 'delete') expect(await db.sessions.get('s')).toBeUndefined()
    else
      expect(await post()).toMatchObject({
        phase: 'stopped',
        spent: 1,
        ...(reason === 'manual' && { message: '手動' }),
      })
    expect(await db.recaps.get('s')).toBeUndefined()
    expect(await count()).toBe(1)
    expect(transport.complete).toHaveBeenCalledTimes(1)
  },
)
it('rejects a destination change after charging but before dispatch', async () => {
  const { run, destination, transport, count } = await setup()
  destination.verifyDestination.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValue(false)
  await run()
  expect(await count()).toBe(1)
  expect(transport.calls).toHaveLength(0)
})
it('guides recovery after repeated settings read failures without sending', async () => {
  const { run, db, post, count, destination, transport } = await setup()
  await db.sessions.update('s', { 'post.attempts': 2 })
  destination.verifyDestination.mockRejectedValueOnce(new Error('native'))
  await run()
  expect(await post()).toMatchObject({
    phase: 'stopped',
    attempts: 3,
    spent: 0,
    message: expect.stringMatching(/開き直し.*設定.*保存状態.*要約を作成/),
  })
  expect(await count()).toBe(0)
  expect(transport.calls).toHaveLength(0)
})
it('waits offline without using an attempt and finishes after reconnection', async () => {
  const { run, db, post, count, online } = await setup()
  await db.sessions.update('s', { 'post.attempts': 2 })
  online.mockReturnValue(false)
  await run()
  expect(await post()).toMatchObject({ phase: 'queued', attempts: 2, message: expect.stringContaining('接続') })
  expect(await count()).toBe(0)
  online.mockReturnValue(true)
  await run()
  expect(await post()).toMatchObject({ phase: 'done', attempts: 3, spent: 2 })
})

it('keeps evidence for terminology in the same extraction without applying changes', async () => {
  const { db, transport, run } = await setup()
  await db.segments.bulkAdd([
    { sessionId: 's', at: 110, speaker: 'self', text: 'グラウドで共有' },
    { sessionId: 's', at: 120, speaker: 'other', text: 'クラウドでお願いします' },
  ])
  const good = { turn: 2, before: 'グラウド', after: 'クラウド' }
  transport.replies[0] = JSON.stringify({
    ...JSON.parse(result),
    edits: [good, { turn: 3, before: 'クラウド', after: '未知語' }, { turn: 4, before: '存在しない', after: '木曜' }],
  })
  await run()
  expect(transport.calls[0]?.system).toContain('用語の誤認識')
  expect(transport.calls).toHaveLength(2)
  expect((await db.recaps.get('s'))?.terms).toEqual([{ ...good, evidence: 3 }])
  expect((await db.segments.toArray())[1]?.editedText).toBeUndefined()
})
it('uses role evidence, not names, and invalidates acknowledgment only for attribution changes', async () => {
  const { db } = await setup()
  const people = Array.from({ length: 3 }, () => ({ id: crypto.randomUUID(), name: '同名' }))
  const source = (await db.segments.toArray())[0]!
  const row = { ...source, participantId: people[0]!.id }
  const rows = [
    row,
    { ...row, speaker: 'other' as const },
    { ...row, participantId: people[1]!.id },
    { ...source, speaker: 'unknown' as const },
  ]
  expect(speakerWarnings([], rows)).toEqual([])
  expect(speakerWarnings(people, rows).map((w) => w.reason)).toEqual([
    '同じ参加者に自分と相手の発言があります',
    '同じ参加者に自分と相手の発言があります',
    '自分の発言が複数の参加者に分かれています',
    '参加者が未割り当てです',
  ])
  const id = row.id!
  await saveTranscript(db, 's', 0, people, [{ id, participantId: row.participantId }], () => true)
  await expect(acknowledgeSpeakers(db, 's', 1, () => false)).rejects.toThrow()
  expect((await db.sessions.get('s'))?.speakersReviewed).toBeUndefined()
  expect(await acknowledgeSpeakers(db, 's', 1, () => true)).toBe(true)
  await saveTranscript(db, 's', 1, people, [{ id, participantId: row.participantId, editedText: '金曜' }], () => true)
  expect((await db.sessions.get('s'))?.speakersReviewed).toBe(true)
  await saveTranscript(db, 's', 2, people.slice(1), [], () => true)
  expect((await db.sessions.get('s'))?.speakersReviewed).toBeUndefined()
  expect((await db.segments.get(id))?.participantId).toBeUndefined()
  expect(await acknowledgeSpeakers(db, 's', 1, () => true)).toBe(false)
})
it('keeps processing across unrelated microphone changes', async () => {
  const { run, transport, post, store } = await setup()
  vi.spyOn(transport, 'complete')
    .mockImplementationOnce(async () => {
      await store.update((s) => ({ ...s, mic: s.mic === 'phone' ? 'glasses' : 'phone' }))
      return result
    })
    .mockResolvedValueOnce(support)
  await run()
  expect(await post()).toMatchObject({ phase: 'done', spent: 2 })
})
it('retries a transient read failure just before reserving a slot', async () => {
  const { run, destination, post, count } = await setup()
  destination.verifyDestination.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('read'))
  await run()
  expect(await post()).toMatchObject({ phase: 'done', attempts: 2, spent: 2 })
  expect(await count()).toBe(2)
})
it('preserves automatic usage but no generated content after an edit', async () => {
  const { run, db, post } = await setup()
  await run()
  const [row] = await db.segments.toArray()
  await saveTranscript(db, 's', 0, [], [{ id: row!.id!, editedText: '金曜' }], () => true)
  expect(await post()).toBeUndefined()
  expect((await db.sessions.get('s'))?.postCalls).toBe(2)
})

it('does not take over another active WebView dispatch when Web Locks are available', async () => {
  const { run, db, post } = await setup()
  await db.sessions.update('s', { 'post.phase': 'sending', 'post.spent': 1 })
  const old = Object.getOwnPropertyDescriptor(navigator, 'locks')
  const request = vi.fn(async (_key: string, _options: unknown, fn: (value: null) => Promise<void>) => fn(null))
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } })
  try {
    await run()
    expect(request).toHaveBeenCalledWith(expect.stringContaining(db.name), { ifAvailable: true }, expect.any(Function))
    expect(await post()).toMatchObject({ phase: 'sending', spent: 1 })
  } finally {
    if (old) Object.defineProperty(navigator, 'locks', old)
    else Reflect.deleteProperty(navigator, 'locks')
  }
})
it.each(['full erase', 'correction', 'clear title', 'lower cap'] as const)(
  'checks %s while extracting',
  async (change) => {
    const { run, transport, db, post, store } = await setup()
    vi.spyOn(transport, 'complete')
      .mockImplementationOnce(async () => {
        if (change === 'full erase') await deleteAllData(db)
        if (change === 'correction')
          await saveTranscript(
            db,
            's',
            0,
            [],
            [{ id: (await db.segments.toArray())[0]!.id!, editedText: '金曜' }],
            () => true,
          )
        if (change === 'clear title') await renameSession(db, 's', '所有者の題名', '')
        if (change === 'lower cap') await store.update((s) => ({ ...s, caps: { ...s.caps, dailyCalls: 1 } }))
        return result
      })
      .mockResolvedValueOnce(support)
    await run()
    if (change === 'clear title') {
      expect((await db.sessions.get('s'))?.hideAutoTitle).toBe(true)
      expect(await post()).toMatchObject({ phase: 'done' })
    } else {
      expect(transport.complete).toHaveBeenCalledTimes(1)
      expect(await db.recaps.get('s')).toBeUndefined()
      if (change === 'full erase') expect(await db.sessions.count()).toBe(0)
      if (change === 'correction') expect((await db.sessions.get('s'))?.postCalls).toBe(1)
      if (change === 'lower cap') expect(await post()).toMatchObject({ phase: 'stopped', spent: 1 })
    }
  },
)

it.each([1, 2])('preserves an uncharged job suspended during verification %i', async (n) => {
  const { run, abort, destination, post, count } = await setup()
  if (n === 2) destination.verifyDestination.mockResolvedValueOnce(true)
  destination.verifyDestination.mockImplementationOnce(async () => {
    abort.abort()
    return true
  })
  await run()
  expect(await post()).toMatchObject({ phase: 'queued', spent: 0, attempts: 0 })
  expect(await count()).toBe(0)
})
it('treats rejected Web Lock acquisition as unavailable and uses the database guard', async () => {
  const { run, post } = await setup()
  const old = Object.getOwnPropertyDescriptor(navigator, 'locks')
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: { request: vi.fn().mockRejectedValue(new Error('unsupported')) },
  })
  try {
    await run()
    expect(await post()).toMatchObject({ phase: 'done', spent: 2 })
  } finally {
    if (old) Object.defineProperty(navigator, 'locks', old)
    else Reflect.deleteProperty(navigator, 'locks')
  }
})
it('rejects a different daily allowance in persisted settings', async () => {
  const { store, kv, db } = await harness()
  const { AppStore } = await import('../src/ui/store')
  await store.update((s) => ({ ...s, appearance: 'dark' }))
  const other = await AppStore.open(kv, db)
  const id = store.summaryDestination()!
  await other.update((s) => ({ ...s, caps: { ...s.caps, dailyCalls: 1 } }))
  expect(await store.verifyDestination(id)).toBe(false)
})
it('uses an ellipsis even when the leading supported sentence exceeds the owner title limit', async () => {
  const { transport, run, post } = await setup()
  transport.replies[0] = result.replace('提出は木曜。', '語'.repeat(81))
  await run()
  expect((await post())?.title).toBe('語'.repeat(59) + '…')
})
it.each(['partial', 'refused'] as const)('does not retry a %s response', async (reason) => {
  const { run, transport, count, post } = await setup()
  const { LlmError } = await import('../src/llm/client')
  transport.replies[0] = reason === 'partial' ? result.slice(0, -1) : new LlmError('badRequest')
  await run()
  await run()
  expect(await post()).toMatchObject({ phase: 'stopped', spent: 1 })
  expect(await count()).toBe(1)
  expect(transport.calls).toHaveLength(1)
})

it('charges verification to the new day even across a local date boundary', async () => {
  const { db, run, now, transport, post } = await setup()
  vi.spyOn(transport, 'complete')
    .mockImplementationOnce(async () => {
      now.mockReturnValue(86400400)
      return result
    })
    .mockResolvedValueOnce(support)
  await run()
  expect((await usageOn(db, 400)).llmCalls).toBe(1)
  expect((await usageOn(db, 86400400)).llmCalls).toBe(1)
  expect((await post())?.phase).toBe('done')
})
it('does not overspend after another request takes the remaining slot', async () => {
  const { db, run, store, transport, post, count } = await setup()
  await store.update((s) => ({ ...s, caps: { ...s.caps, dailyCalls: 2 } }))
  const { takeDailyCall } = await import('../src/db')
  vi.spyOn(transport, 'complete').mockImplementationOnce(async () => {
    await takeDailyCall(
      db,
      () => 400,
      () => 2,
      new AbortController().signal,
    )
    return result
  })
  await run()
  expect(await count()).toBe(2)
  expect(await post()).toMatchObject({ phase: 'stopped', spent: 1 })
  expect(transport.complete).toHaveBeenCalledTimes(1)
})
it('never revives an expired source during dispatch', async () => {
  const { db, run, transport } = await setup()
  const { reconcile, grace } = await import('../src/retention')
  const at = 50 * 86400000
  await db.retention.put({
    id: 'local',
    days: 30,
    revision: crypto.randomUUID(),
    checked: at,
    pending: [{ id: 's', end: 300, since: at - grace }],
  })
  vi.spyOn(transport, 'complete').mockImplementationOnce(async () => {
    await reconcile(db, undefined, () => at)
    return result
  })
  await run()
  expect(await db.sessions.count()).toBe(0)
  expect(await db.recaps.count()).toBe(0)
  expect(transport.complete).toHaveBeenCalledTimes(1)
})

it('allows a pending support-only setting write while the summary destination remains valid', async () => {
  const { savingAI, post, run } = await setup()
  savingAI.mockReturnValue(true)
  await run()
  expect((await post())?.phase).toBe('done')
})
it.each([0, 1, 2, 5])('offers manual generation after unverified settings at check %i', async (n) => {
  const { destination, post, run, db } = await setup()
  const { postStatus } = await import('../src/ui/postprocess')
  expect(postStatus((await db.sessions.get('s'))!)).not.toContain('次回起動時に再開')
  for (let i = 0; i < n; i++) destination.verifyDestination.mockResolvedValueOnce(true)
  destination.verifyDestination.mockResolvedValue(false)
  await run()
  expect((await post())?.message).toContain('自動では再開しません')
  expect((await post())?.message).toContain('要約を作成')
})

it.each(['showSupport', 'showMinutes'] as const)(
  'checks the actual %s save during a paid extraction',
  async (field) => {
    const { db, store, kv } = await harness()
    const transport = new StubTransport()
    await db.sessions.add(session('s'))
    await db.segments.add({ sessionId: 's', at: 100, text: '提出は木曜', speaker: 'self' })
    await finalizeSession(db, 's', 300, undefined, {
      id: 'job',
      sessionCap: 10,
      destination: store.summaryDestination(),
    })
    let finish!: () => void
    let pending!: Promise<void>
    const hold = new Promise<void>((resolve) => {
      finish = resolve
    })
    const save = kv.set
    vi.spyOn(kv, 'set').mockImplementation(async (...args) => {
      await hold
      return save(...args)
    })
    vi.spyOn(transport, 'complete')
      .mockImplementationOnce(async () => {
        pending = store.saveConversationAI(field, false)
        return result
      })
      .mockResolvedValueOnce(support)
    try {
      await processSession(
        {
          db,
          destination: store,
          transport,
          getSettings: () => store.get().settings,
          refresh: () => {},
          savingAI: () => !!store.get().pendingAI,
          now: () => 400,
        },
        's',
        new AbortController().signal,
      )
      expect(store.get().pendingAI).toBe(true)
      expect((await db.sessions.get('s'))?.post).toMatchObject(
        field === 'showSupport' ? { phase: 'done', spent: 2 } : { phase: 'stopped', spent: 1 },
      )
    } finally {
      finish()
      await pending
    }
  },
)
it('preserves the last retry through three interruptions and resumes successfully', async () => {
  const { db, store, transport, destination, post, run } = await setup()
  await db.sessions.update('s', { 'post.attempts': 2 })
  for (let i = 0; i < 3; i++) {
    const interruption = new AbortController()
    destination.verifyDestination.mockImplementationOnce(async () => {
      interruption.abort()
      return true
    })
    await processSession(
      {
        db,
        destination,
        transport,
        getSettings: () => store.get().settings,
        refresh: () => {},
        savingAI: undefined,
        now: () => 400,
      },
      's',
      interruption.signal,
    )
    expect(await post()).toMatchObject({ phase: 'queued', spent: 0, attempts: 2 })
  }
  await run()
  expect(await post()).toMatchObject({ phase: 'done', spent: 2, attempts: 3 })
})
it.each([3, 4, 6])('explains failed native read after a committed charge on check %i', async (check) => {
  const { run, destination, count, post, transport } = await setup()
  for (let i = 1; i < check; i++) destination.verifyDestination.mockResolvedValueOnce(true)
  destination.verifyDestination.mockRejectedValueOnce(new Error('native'))
  await run()
  await run()
  expect(await count()).toBe(check === 6 ? 2 : 1)
  expect(transport.calls).toHaveLength(check === 3 ? 0 : check === 4 ? 1 : 2)
  expect((await post())?.message).toContain('設定を確認できない')
  expect((await post())?.message).toContain('要約を作成')
})
it('clears the pending permission guard even when save rejects', async () => {
  const { store, kv } = await harness()
  const id = store.summaryDestination()!
  vi.spyOn(kv, 'set').mockRejectedValueOnce(new Error('native'))
  const save = store.saveConversationAI('showMinutes', false)
  expect(store.summaryDestination()).toBeUndefined()
  await expect(save).rejects.toThrow()
  expect(await store.verifyDestination(id)).toBe(true)
})
it('never retries a timeout after a paid request', async () => {
  const { run, post, count, transport } = await setup()
  const { LlmError } = await import('../src/llm/client')
  transport.replies[0] = new LlmError('timeout')
  await run()
  await run()
  expect(await post()).toMatchObject({ phase: 'stopped', attempts: 1, spent: 1 })
  expect(transport.calls).toHaveLength(1)
  expect(await count()).toBe(1)
})
it.each([
  'ok',
  'unknown',
  'relaunch',
  'revoke',
  'late',
  'disable',
  'limit',
  'withdraw',
  'erase',
  'regenerate',
  'merged',
  'mergeDuring',
  'stopped',
  'truncated',
  'roundtrip',
  'openclaw',
  'concurrent',
] as const)('§134 send only the authorized automatic recap %s', async (mode) => {
  const { db, store, destination, run } = await setup()
  const { AGENT_ORIGINS } = await import('../src/providers')
  const site = 'https://assistant.invalid'
  const kind = mode === 'openclaw' ? 'openclaw' : 'hermes'
  const before = AGENT_ORIGINS[kind]
  vi.stubGlobal('origin', 'https://app.invalid')
  AGENT_ORIGINS[kind] = new Set([site])
  const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    if (mode === 'unknown') throw Error()
    if (mode === 'truncated')
      return new Response('data: {"choices":[{"index":0,"delta":{"content":"途中"}}]}\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    return new Response(
      'data: {"choices":[{"index":0,"delta":{"content":"処理しました"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } },
    )
  })
  try {
    const row = {
      id: crypto.randomUUID(),
      kind: kind as 'hermes' | 'openclaw',
      label: '接続先',
      model: kind === 'hermes' ? '' : 'main',
      endpoint: { baseUrl: site + '/v1', keyOrigin: site, apiKey: 'test-memory-key' },
    }
    await store.update((s) => ({
      ...s,
      agents: [row],
      defaultAgentId: row.id,
      caps: { ...s.caps, dailyCalls: mode === 'limit' ? 2 : 1500 },
    }))
    await store.grantMemory(store.get().settings)
    const consent = store.memoryDestination()!
    const launch = mode === 'relaunch' ? 'other' : 'current'
    if (mode !== 'disable') await db.sessions.update('s', { 'post.memory': { consent, launch, state: 'skipped' } })
    let checks = 0
    Object.assign(destination, {
      memoryDestination: () => store.memoryDestination(),
      verifyMemory: async (id: string) => {
        if (mode === 'late' && ++checks === 2) await db.memoryGrants.clear()
        return store.verifyMemory(id)
      },
    })
    if (mode === 'merged') await db.sessions.update('s', { mergeId: 'group' })
    if (mode === 'stopped') {
      await stopAutomatic(db, 's')
      const { postStatus } = await import('../src/ui/postprocess')
      expect(postStatus((await db.sessions.get('s'))!)).toContain('自動共有されていません')
      return
    }
    if (mode === 'roundtrip') {
      await store.update((s) => ({ ...s, defaultAgentId: null }))
      await store.update((s) => ({ ...s, defaultAgentId: row.id }))
      await store.grantMemory(store.get().settings)
      expect(store.memoryDestination()).not.toBe(consent)
    }
    if (mode === 'revoke') await store.update((s) => ({ ...s, memoryConsent: undefined }))
    if (mode === 'withdraw' || mode === 'erase' || mode === 'regenerate' || mode === 'mergeDuring') {
      let release!: () => void
      send.mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            release = () => resolve(new Response(''))
          }),
      )
      const pending = run()
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
      const signal = send.mock.calls[0]![1]!.signal!
      expect(signal.aborted).toBe(false)
      if (mode === 'withdraw') await store.update((s) => ({ ...s, memoryConsent: undefined }))
      if (mode === 'erase') await deleteSession(db, 's')
      if (mode === 'mergeDuring') await db.sessions.update('s', { mergeId: 'group' })
      if (mode === 'regenerate') await db.recaps.update('s', { generation: 'another' })
      try {
        await vi.waitFor(() => expect(signal.aborted).toBe(true))
      } finally {
        release()
        await pending
      }
      await run()
      expect(send).toHaveBeenCalledOnce()
      return
    }
    if (mode === 'concurrent') await Promise.all([run(), run()])
    else await run()
    await run()
    const post = (await db.sessions.get('s'))?.post
    expect(post?.phase).toBe('done')
    const success = mode === 'ok' || mode === 'concurrent' || mode === 'openclaw'
    const sent = success || mode === 'unknown' || mode === 'truncated'
    expect(send).toHaveBeenCalledTimes(sent ? 1 : 0)
    expect(post?.memory?.state).toBe(
      mode === 'disable' ? undefined : success ? 'acknowledged' : sent || mode === 'late' ? 'uncertain' : 'skipped',
    )
    const { postStatus } = await import('../src/ui/postprocess')
    const status = postStatus((await db.sessions.get('s'))!)
    if (mode === 'disable') expect(status).not.toContain('共有')
    else
      expect(status).toContain(
        success ? '記憶の有無は接続先で確認' : sent || mode === 'late' ? '共有結果は未確認' : '自動共有されていません',
      )
    if (sent) {
      const body = String(send.mock.calls[0]?.[1]?.body)
      expect(body).toContain('提出は木曜。')
      expect(body).not.toContain('所有者の題名')
      const [first] = await db.segments.toArray()
      await saveTranscript(db, 's', 0, [], [{ id: first!.id!, editedText: '金曜' }], () => true)
      const after = postStatus((await db.sessions.get('s'))!)
      expect(after).toContain(success ? '記憶の有無は接続先で確認' : '共有結果は未確認')
    }
  } finally {
    send.mockRestore()
    AGENT_ORIGINS[kind] = before
    vi.unstubAllGlobals()
  }
})
