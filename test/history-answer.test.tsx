// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { usageOn } from '../src/db'
import { lookup } from '../src/history'
import { answerHistory } from '../src/history-answer'
import { historyMatcher } from '../src/history-terms'
import { StubTransport, session } from './helpers/lifecycle'
import { $, byText, click, FAKE_STT_KEY, harness, input, settle, top } from './helpers/ui'

async function setup() {
  const h = await harness()
  const { db, store } = h
  const transport = new StubTransport()
  const cfg = { db, getSettings: () => store.get().settings, now: () => 1000, transport }
  await db.sessions.bulkAdd([
    { ...session('a'), title: '名前は送らない', endedAt: 2 },
    { ...session('b'), modeId: 'x', modeName: '別のモード' },
  ])
  await db.segments.bulkAdd([
    { sessionId: 'a', at: 1, speaker: 'other', text: '青空展の締め切りは火曜日' },
    { sessionId: 'b', at: 100, speaker: 'self', text: '青空展の締め切りは' },
    { sessionId: 'b', at: 110, speaker: 'self', text: '木曜日に変更です' },
  ])
  await db.cues.add({
    sessionId: 'a',
    at: 10,
    label: '回答',
    kind: 'cue',
    trigger: '青空展',
    text: '金曜日',
    quiet: false,
  })
  const abort = new AbortController()
  const query = '青空展の締め切りは？'
  const find = async (q: string) => (await lookup(db, q, abort.signal)).hits
  const hits = await find(query)
  const ask = () => answerHistory(cfg, query, hits, abort.signal)
  const count = async () => (await usageOn(db, 1000)).llmCalls
  h.env.controller.askHistory = (q, s, signal, reserved, stage) => answerHistory(cfg, q, s, signal, reserved, stage)
  async function open() {
    h.env.nav.selectTab('sessions')
    await settle()
    await click($('[data-testid=history-open]'))
    await input($('[data-testid=history-query]'), query)
  }
  return { ...h, cfg, ask, count, find, query, hits, open, transport, abort }
}
it('answers using only numbered speech across modes and charges the day, never the active session', async () => {
  const { ask, transport, db, count } = await setup()
  transport.replies.push('{"sources":[2]}')
  expect((await ask()).sources?.map((h) => h.after)).toEqual(['木曜日に変更です'])
  expect(transport.calls).toHaveLength(1)
  expect(transport.calls[0]).toMatchObject({ singleAttempt: 'history', kind: 'action', use: 'actions', maxTokens: 400 })
  expect(JSON.parse(transport.calls[0]?.user ?? '')).toEqual({
    question: '青空展の締め切りは？',
    passages: [
      { id: 1, text: '青空展の締め切りは火曜日' },
      { id: 2, text: '青空展の締め切りは\n木曜日に変更です' },
    ],
  })
  expect(await count()).toBe(1)
  await transport.calls[0]!.receipt!.settle!(0.03)
  expect((await usageOn(db, 1000)).costUsd).toBe(0.03)
  expect((await db.sessions.get('b'))?.llmCalls).toBe(0)
  expect(await db.cues.count()).toBe(1)
})
it.each([
  '```json\n{"sources":[1]}',
  '{"sources":[]}',
  '{"sources":[3]}',
  '{"sources":[1,1]}',
  '{"sources":[1],"text":"捏造"}',
  '捏造',
])('never displays model prose or invalid citations %s', async (raw) => {
  const { ask, transport, count } = await setup()
  transport.replies.push(raw)
  const answer = await ask()
  expect(answer.sources).toBeUndefined()
  expect(answer.message).not.toContain('捏造')
  expect(await count()).toBe(1)
  expect(transport.calls).toHaveLength(1)
})
it('keeps results local when unsupported or too broad, partial, inferred or metadata-only', async () => {
  const { cfg, ask, transport, count, find, query, hits, store, abort } = await setup()
  for (const local of [
    await find('金曜日'),
    await find('名前は送らない'),
    hits.map((h) => ({ ...h, inferred: true })),
    hits.map((h) => ({ ...h, score: 0.4 })),
    [...hits, ...hits],
    hits.map((h) => ({ ...h, text: '長'.repeat(1201) })),
  ]) {
    await answerHistory(cfg, query, local, abort.signal)
  }
  transport.pre = 'noKey'
  await ask()
  transport.pre = null
  await store.update((s) => ({ ...s, display: { ...s.display, showSupport: false } }))
  await ask()
  expect(await count()).toBe(0)
  expect(transport.calls).toHaveLength(0)
})
it('does not send after source deletion or a failed usage write', async () => {
  const { ask, db, count, transport } = await setup()
  vi.spyOn(db.usage, 'put').mockRejectedValueOnce(new Error('private'))
  expect((await ask()).message).toContain('送信を中止')
  await db.sessions.delete('b')
  expect((await ask()).stale).toBe(true)
  expect(await count()).toBe(0)
  expect(transport.calls).toHaveLength(0)
})
it('rejects late answers after source deletion despite a committed daily reservation', async () => {
  const { ask, db, transport, count } = await setup()
  vi.spyOn(transport, 'complete').mockImplementation(async () => {
    await db.sessions.delete('a')
    return '{"sources":[1]}'
  })
  expect((await ask()).stale).toBe(true)
  expect(await count()).toBe(1)
})
it('submits only once even as the live query refreshes, then removes answers on deletion', async () => {
  const { open, db, transport, count } = await setup()
  await open()
  transport.replies.push('{"sources":[2]}')
  const btn = $('[data-testid=history-ask]')
  btn.click()
  btn.click()
  await vi.waitFor(() => expect($('[data-testid=history-answer]').textContent).toContain('木曜日'))
  await db.sessions.update('b', { lastActiveAt: 500 })
  await settle()
  expect(transport.calls).toHaveLength(1)
  await db.sessions.delete('b')
  await vi.waitFor(() => expect(top().textContent).not.toContain('木曜日'))
  expect(await count()).toBe(1)
})
it('cancels a pending question across settings changes and refuses a late reply', async () => {
  const { open, store, transport } = await setup()
  await open()
  let resolve = (_s: string) => {}
  vi.spyOn(transport, 'complete').mockImplementationOnce(
    () =>
      new Promise<string>((r) => {
        resolve = r
      }),
  )
  await click($('[data-testid=history-ask]'))
  await vi.waitFor(() => expect(transport.complete).toHaveBeenCalledOnce())
  await store.update((s) => ({ ...s, display: { ...s.display, showSupport: false } }))
  resolve('{"sources":[2]}')
  await settle()
  expect(top().textContent).not.toContain('木曜日')
  expect(top().textContent).toContain('変更')
  expect(top().textContent).toContain('1日のAI利用回数を1回分使いました')
})
it('rolls back cancellation during usage write and keeps a committed slot when cancelled afterwards', async () => {
  const h = await setup()
  const put = h.db.usage.put.bind(h.db.usage)
  vi.spyOn(h.db.usage, 'put').mockImplementationOnce((row) => {
    h.abort.abort()
    return put(row)
  })
  await h.ask()
  expect(await h.count()).toBe(0)
  expect(h.transport.calls).toHaveLength(0)
  const next = await setup()
  const get = next.db.sessions.bulkGet.bind(next.db.sessions)
  let reads = 0
  vi.spyOn(next.db.sessions, 'bulkGet').mockImplementation((ids) => {
    if (++reads === 3) next.abort.abort()
    return get(ids)
  })
  await next.ask()
  expect(await next.count()).toBe(1)
  expect(next.transport.calls).toHaveLength(0)
})
it('keeps the local results on exhaustion of the daily budget', async () => {
  const h = await setup()
  await h.store.update((s) => ({ ...s, caps: { ...s.caps, dailyCalls: 1 } }))
  await h.ask()
  await h.open()
  await click($('[data-testid=history-ask]'))
  await vi.waitFor(() => expect($('[data-testid=history-answer]').textContent).toContain('上限'))
  expect($('[data-testid=history-results]').textContent).toContain('木曜日')
  expect(await h.count()).toBe(1)
  expect(h.transport.calls).toHaveLength(1)
})
it('keeps both neighbouring finals around a split match including a correction', async () => {
  const { db, cfg, abort, transport } = await setup()
  await db.segments.bulkAdd(
    ['前の予定を訂正します', '若葉展', 'の締切は', '火曜ではなく木曜です'].map((text, i) => ({
      sessionId: 'a',
      speaker: 'self' as const,
      at: 10000 + i,
      text,
    })),
  )
  const q = '若葉展の締切は？'
  const { candidates } = await lookup(db, q, abort.signal)
  transport.replies.push('{"sources":[1]}')
  const reply = await answerHistory(cfg, q, candidates, abort.signal)
  expect(reply.sources?.[0]).toMatchObject({ before: '前の予定を訂正します', after: '火曜ではなく木曜です' })
  expect(JSON.parse(transport.calls[0]?.user ?? '').passages[0].text).toBe(
    '前の予定を訂正します\n若葉展\nの締切は\n火曜ではなく木曜です',
  )
})
it('abstains on four original hits even if AI content fills the visible page', async () => {
  const { db, open, count, transport } = await setup()
  await db.segments.bulkAdd(
    ['港町 納期', '港町の納期', '港町の納期', '港町の納期'].map((text, i) => ({
      sessionId: 'b',
      speaker: 'unknown' as const,
      at: 40000 + i,
      text,
    })),
  )
  await db.cues.bulkAdd(
    Array.from({ length: 49 }, (_, i) => ({
      sessionId: 'a',
      kind: 'cue' as const,
      label: '回答',
      quiet: false,
      at: i,
      text: '港町 納期',
      trigger: '',
    })),
  )
  await open()
  await input($('[data-testid=history-query]'), '港町 納期')
  await click($('[data-testid=history-ask]'))
  await vi.waitFor(() => expect($('[data-testid=history-answer]').textContent).toContain('絞り込めません'))
  expect(transport.calls).toHaveLength(0)
  expect(await count()).toBe(0)
})
it('cancels an outstanding question before opening an original conversation', async () => {
  const { open, transport } = await setup()
  await open()
  let release = () => {}
  const call = vi.spyOn(transport, 'complete').mockImplementation(
    () =>
      new Promise<string>((resolve) => {
        release = () => resolve('{"sources":[1]}')
      }),
  )
  await click($('[data-testid=history-ask]'))
  await vi.waitFor(() => expect(call).toHaveBeenCalledOnce())
  const row = Array.from($('[data-testid=history-results]').querySelectorAll('ion-item')).find((el) =>
    el.textContent?.includes('火曜日'),
  )
  if (!row) throw new Error('missing record')
  await click(row)
  expect(call.mock.calls[0]?.[1].aborted).toBe(true)
  release()
})
it('shows an adjacent correction separately on the phone, accepting fenced JSON', async () => {
  const { db, open, transport } = await setup()
  await db.segments.add({ sessionId: 'a', at: 2, speaker: 'self', text: 'やっぱり木曜にしましょう' })
  transport.replies.push('```json\n{"sources":[1]}\n```')
  await open()
  await click($('[data-testid=history-ask]'))
  await vi.waitFor(() => expect($('[data-testid=history-answer]').textContent).toContain('やっぱり木曜'))
  const text = $('[data-testid=history-answer]').textContent
  expect(text).toContain('後からの訂正')
  expect(text).toMatch(/相手.*火曜日.*直後の発言.*自分/)
  expect(transport.calls[0]?.user).not.toContain('やっぱり木曜')
})
it('reports the spent slot when a question is cancelled', async () => {
  const { open, transport } = await setup()
  await open()
  const call = vi
    .spyOn(transport, 'complete')
    .mockImplementation(
      async (_, signal) =>
        new Promise<string>((_, reject) => signal.addEventListener('abort', () => reject(new Error()))),
    )
  await click($('[data-testid=history-ask]'))
  await vi.waitFor(() => expect(call).toHaveBeenCalledOnce())
  await click(byText('質問を中止', 'ion-button'))
  expect(top().textContent).toContain('1日のAI利用回数を1回分使いました')
})
it('explains effort rejection without retrying', async () => {
  const { open, transport, count } = await setup()
  const call = vi.spyOn(transport, 'complete').mockImplementation(async (req) => {
    req.onHistoryEffortRejected?.()
    throw new Error('private')
  })
  await open()
  await click($('[data-testid=history-ask]'))
  await vi.waitFor(() => expect($('[data-testid=history-answer]').textContent).toContain('再起動かデータの全削除まで'))
  expect(call).toHaveBeenCalledOnce()
  expect(await count()).toBe(1)
})
it('keeps local results and identifies a failed question', async () => {
  const { open, env } = await setup()
  env.controller.askHistory = async () => {
    throw new Error('private')
  }
  await open()
  await click($('[data-testid=history-ask]'))
  await vi.waitFor(() => expect($('[data-testid=history-answer]').textContent).toContain('AIへの質問に失敗'))
  expect($('[data-testid=history-results]').textContent).toContain('木曜日')
  expect(top().textContent).not.toContain('private')
})
it.each([14999, 15000, 15001, 16000])(
  'respects the next-turn boundary at %i ms for a normalized natural question',
  async (delay) => {
    const { db, abort } = await setup()
    await db.segments.bulkAdd([
      { sessionId: 'b', at: 30000, speaker: 'self', text: 'AB12の納期は火曜です' },
      { sessionId: 'b', at: 30000 + delay, speaker: 'other', text: '木曜に変更しましょう' },
    ])
    const { candidates } = await lookup(db, 'ＡＢ１２の納期はいつですか？', abort.signal)
    expect(candidates).toHaveLength(1)
    expect(candidates[0]?.following?.text).toBe(delay <= 15000 ? '木曜に変更しましょう' : undefined)
  },
)
it.each(
  [['港町の納期は火曜'], ['港町', '納期は火曜'], ['港町', '納期は火曜', '港町', '納期は火曜']].map((parts) => ({
    parts,
  })),
)('retains corrections after the same speaker continues and merges overlap $parts', async ({ parts }) => {
  const { db, abort, transport, cfg } = await setup()
  const lines = [...parts, 'でいいよね']
  await db.segments.bulkAdd(lines.map((text, i) => ({ sessionId: 'b', at: 30000 + i, speaker: 'self' as const, text })))
  await db.segments.add({ sessionId: 'b', at: 31000, speaker: 'other', text: 'いや木曜です' })
  const query = '港町 納期'
  const { candidates } = await lookup(db, query, abort.signal)
  expect(candidates).toHaveLength(1)
  expect(candidates[0]?.ids).toHaveLength(parts.length)
  expect(candidates[0]?.following).toMatchObject({ text: 'いや木曜です', label: '相手' })
  transport.replies.push('{"sources":[1]}')
  await answerHistory(cfg, query, candidates, abort.signal)
  expect(JSON.parse(transport.calls[0]?.user ?? '').passages).toEqual([{ id: 1, text: lines.join('\n') }])
})
it('allows local lookup while cancellation settles and still reports the late charge', async () => {
  const { env, open } = await setup()
  let finish = () => {}
  const ask = vi.fn<NonNullable<typeof env.controller.askHistory>>(
    (_q, _hits, _signal, charge) =>
      new Promise((resolve) => {
        finish = () => {
          charge?.()
          resolve({ message: '古い回答' })
        }
      }),
  )
  env.controller.askHistory = ask
  await open()
  await click($('[data-testid=history-ask]'))
  await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce())
  await click(byText('質問を中止', 'ion-button'))
  expect(top().textContent).toContain('前の質問を終了')
  await click($('[data-testid=history-submit]'))
  await vi.waitFor(() => expect($('[data-testid=history-results]').textContent).toContain('木曜日'))
  expect($('[data-testid=history-ask]').hasAttribute('disabled')).toBe(true)
  await click($('[data-testid=history-ask]'))
  expect(ask).toHaveBeenCalledOnce()
  finish()
  await settle()
  expect(top().textContent).toContain('1日のAI利用回数を1回分使いました')
  expect(top().textContent).not.toContain('古い回答')
  expect($('[data-testid=history-ask]').hasAttribute('disabled')).toBe(false)
})
it.each([1200, 1201])(
  'counts shared context once at %i code points without removing distinct repeated speech',
  async (size) => {
    const { db, transport, cfg, abort } = await setup()
    const lines = ['先に確認', '港町の納期', '港町の納期', '補足', '港町の納期は木曜', '']
    lines[5] = '長'.repeat(size - Array.from(lines.join('\n')).length)
    await db.segments.bulkAdd(
      lines.map((text, i) => ({ sessionId: 'b', speaker: 'self' as const, at: 40000 + i, text })),
    )
    await db.segments.add({ sessionId: 'b', at: 41000, speaker: 'other', text: '変更します' })
    const { hits, candidates } = await lookup(db, '港町', abort.signal)
    expect(hits).toHaveLength(3)
    expect(candidates).toHaveLength(1)
    expect(candidates[0]?.following?.text).toBe('変更します')
    transport.replies.push('{"sources":[1]}')
    await answerHistory(cfg, '港町', candidates, abort.signal)
    expect(transport.calls).toHaveLength(size === 1200 ? 1 : 0)
    if (size === 1200)
      expect(JSON.parse(transport.calls[0]?.user ?? '').passages).toEqual([{ id: 1, text: lines.join('\n') }])
  },
)
it('keeps speaker changes and recording gaps separate when counting answers', async () => {
  const { db, abort } = await setup()
  await db.segments.bulkAdd(
    (['self', 'other', 'self', 'self'] as const).map((speaker, i) => ({
      sessionId: 'b',
      speaker,
      at: 40000 + i * 100,
      text: '港町の納期',
    })),
  )
  await db.sessions.update('b', { gaps: [{ from: 40240, to: 40250 }] })
  const { candidates } = await lookup(db, '港町', abort.signal)
  expect(candidates).toHaveLength(4)
})
it('labels the next turn after same-role context separately in local results', async () => {
  const { open, db } = await setup()
  await db.segments.add({ sessionId: 'b', at: 150, speaker: 'other', text: '訂正します' })
  await open()
  await click($('[data-testid=history-submit]'))
  await vi.waitFor(() =>
    expect($('[data-testid=history-results]').textContent).toMatch(/直後の発言.*木曜日.*その次の発言.*訂正します/),
  )
})

it('rejects a stale transcript revision before charging a history question', async () => {
  const { db, ask, count, transport } = await setup()
  await db.sessions.update('a', { transcriptRevision: 1 })
  expect((await ask()).stale).toBe(true)
  expect(transport.calls).toHaveLength(0)
  expect(await count()).toBe(0)
})
it('discards a history answer if a participant was corrected during the request', async () => {
  const { db, ask, count, transport } = await setup()
  transport.complete = async () => {
    await db.sessions.update('a', { transcriptRevision: 1 })
    return '{"sources":[1]}'
  }
  const result = await ask()
  expect(result.stale).toBe(true)
  expect(result.sources).toBeUndefined()
  expect(await count()).toBe(1)
})
it('uses corrected speech, preserving speaker boundaries and keeping participant metadata local', async () => {
  const { db, find, transport, cfg, abort } = await setup()
  await db.sessions.update('a', {
    transcriptRevision: 1,
    participants: [
      { id: 'one', name: '一人目' },
      { id: 'two', name: '二人目' },
    ],
  })
  await db.segments.where('sessionId').equals('a').modify({ participantId: 'one', editedText: '校正会の期限は水曜' })
  await db.segments.add({ sessionId: 'a', at: 1, speaker: 'other', text: '確認します', participantId: 'two' })
  const hits = await find('校正会')
  const hit = hits.find((h) => h.kind === 'speech')
  expect(hit?.text).toBe('校正会の期限は水曜')
  expect(hit?.label).toContain('一人目')
  expect(hit?.after).toBeUndefined()
  expect(hit?.following?.label).toContain('二人目')
  expect((await find('火曜日')).some((h) => h.kind === 'speech' && h.source.id === 'a')).toBe(false)
  transport.replies.push('{"sources":[1]}')
  const reply = await answerHistory(cfg, '校正会', hits, abort.signal)
  expect(reply.sources?.[0]?.label).toContain('一人目')
  expect(JSON.parse(transport.calls[0]!.user).passages).toEqual([{ id: 1, text: '校正会の期限は水曜' }])
})
it('finds a name without spending a request and hides it after removal', async () => {
  const { db, open, transport, count } = await setup()
  const name = '司会担当'
  const participantId = crypto.randomUUID()
  await db.sessions.update('a', { participants: [{ id: participantId, name }], transcriptRevision: 1 })
  await open()
  await input($('[data-testid=history-query]'), name)
  await click($('[data-testid=history-ask]'))
  await vi.waitFor(() => expect(top().textContent).toContain('話者1・司会担当'))
  expect(transport.calls).toHaveLength(0)
  expect(await count()).toBe(0)
  await db.sessions.update('a', { participants: [], transcriptRevision: 2 })
  await vi.waitFor(() => expect(top().textContent).not.toContain('話者1・司会担当'))
})
it('excludes task text, dates and labels even with a matching speech result', async () => {
  const { db, query, find, cfg, abort, transport, count } = await setup()
  await db.tasks.add({
    id: 'a',
    createdAt: 123,
    title: '青空展の締め切りは極秘',
    category: '家庭',
    urgent: true,
    due: '2030-11-25',
    revision: 1,
    status: 'open',
  })
  const matches = await find(query)
  expect(matches.some((h) => h.kind === 'task')).toBe(true)
  transport.replies.push('{"sources":[1]}')
  const reply = await answerHistory(cfg, query, matches, abort.signal)
  expect(reply.sources?.[0]?.kind).toBe('speech')
  expect(transport.calls[0]?.user).not.toMatch(/極秘|家庭|急ぎ|2030-11-25/u)
  expect(await count()).toBe(1)
  await answerHistory(cfg, '極秘', await find('極秘'), abort.signal)
  expect(await count()).toBe(1)
})

const expandTerms = JSON.stringify({ anchors: ['青空展'], expressions: ['納期', '締め切り'] })
async function expanded(h: Awaited<ReturnType<typeof setup>>, q = '青空展の納期は？') {
  await h.open()
  await input($('[data-testid=history-query]'), q)
  await click($('[data-testid=history-expand]'))
  await vi.waitFor(() => expect($('[data-testid=history-answer]').textContent).not.toBe(''))
}

it('expands only the explicit question before sending dated evidence across modes', async () => {
  const h = await setup()
  h.transport.replies.push(expandTerms, '{"sources":[2]}')
  await expanded(h)
  expect(JSON.parse(h.transport.calls[0]!.user)).toEqual({ question: '青空展の納期は？' })
  expect(JSON.parse(h.transport.calls[1]!.user).passages).toEqual([
    { id: 1, speaker: 'other', text: '青空展の締め切りは火曜日' },
    { id: 2, speaker: 'self', text: '青空展の締め切りは\n木曜日に変更です' },
  ])
  expect(h.transport.calls.every((c) => c.singleAttempt === 'history' && c.use === 'actions')).toBe(true)
  expect(await h.count()).toBe(2)
  expect($('[data-testid=history-answer]').textContent).toContain('木曜日')
  await h.db.sessions.delete('b')
  await vi.waitFor(() => expect(top().textContent).not.toContain('木曜日'))
})

it.each(['invented', 'generic', 'empty', 'malformed', 'long', 'partial'])(
  'refuses unsafe expansion %s before sending history',
  async (scenario) => {
    const h = await setup()
    const term = {
      invented: '締め切り',
      generic: 'いつ',
      empty: '',
      malformed: '青空展',
      long: '青空展',
      partial: '空展',
    }[scenario]
    h.transport.replies.push(
      scenario === 'malformed'
        ? '{}'
        : JSON.stringify({ anchors: [term], expressions: scenario === 'long' ? ['あ'.repeat(65)] : [] }),
    )
    await expanded(h, '青空展の納期はいつ？')
    expect(h.transport.calls).toHaveLength(1)
    expect(await h.count()).toBe(1)
    expect($('[data-testid=history-answer]').textContent).toContain('検索語')
  },
)

it.each(['off', 'cap', 'missing'])('does not dispatch expanded evidence on %s', async (why) => {
  const h = await setup()
  if (why === 'off') await h.store.update((s) => ({ ...s, display: { ...s.display, showSupport: false } }))
  if (why === 'cap') await h.store.update((s) => ({ ...s, caps: { ...s.caps, dailyCalls: 1 } }))
  h.transport.replies.push(why === 'missing' ? JSON.stringify({ anchors: ['別件'], expressions: [] }) : expandTerms)
  await expanded(h, why === 'missing' ? '別件の予定は？' : '青空展の納期は？')
  expect(h.transport.calls).toHaveLength(why === 'off' ? 0 : 1)
  expect(await h.count()).toBe(why === 'off' ? 0 : 1)
})

it('keeps the promise, deferral and exact identifier while excluding longer names and identifiers', async () => {
  const h = await setup()
  const texts = [
    '森さん、A12は明日お送りします。',
    '森さんのA12は保留。',
    '大森さんのA12は保留。',
    '森さんのA123は保留。',
    '森さんは明日休みです。',
  ]
  for (const [i, text] of texts.entries()) {
    const id = 'promise' + i
    await h.db.sessions.add(session(id))
    await h.db.segments.add({ sessionId: id, at: i + 1, text, speaker: 'self' })
  }
  h.transport.replies.push(
    JSON.stringify({ anchors: ['森さん'], expressions: ['お送りします', '保留'] }),
    '{"sources":[1,2]}',
  )
  await expanded(h, '森さんにA12の件で何を約束した？')
  expect(JSON.parse(h.transport.calls[1]!.user).passages.map((p: { text: string }) => p.text)).toEqual(
    texts.slice(0, 2),
  )
})

it.each(['normal', 'gap', 'too long'])('bounds a separate response to an implicit request: %s', async (scenario) => {
  const h = await setup()
  const reply = scenario === 'too long' ? 'あ'.repeat(1200) : 'それ、やっときます。'
  await h.db.sessions.add({ ...session('c'), gaps: scenario === 'gap' ? [{ from: 2, to: 3 }] : [] })
  await h.db.segments.bulkAdd([
    { sessionId: 'c', at: 1, text: '秋祭りの資料作りをお願いできますか？', speaker: 'other' },
    { sessionId: 'c', at: 4, text: reply, speaker: 'self' },
  ])
  h.transport.replies.push(
    JSON.stringify({ anchors: ['秋祭り', '資料作り'], expressions: ['お願い'] }),
    '{"sources":[1]}',
  )
  await expanded(h, '秋祭りの資料作りを引き受けた？')
  if (scenario === 'too long') expect(h.transport.calls).toHaveLength(1)
  else {
    const p = JSON.parse(h.transport.calls[1]!.user).passages[0]
    expect(p.reply).toBe(scenario === 'gap' ? undefined : reply)
    expect(p.text).not.toContain(reply)
  }
})

it('does not continue after cancelling a delayed term request', async () => {
  const h = await setup()
  let release!: (r: string) => void
  const call = vi.spyOn(h.transport, 'complete').mockReturnValueOnce(
    new Promise<string>((r) => {
      release = r
    }),
  )
  await h.open()
  await click($('[data-testid=history-expand]'))
  await vi.waitFor(() => expect(call).toHaveBeenCalledOnce())
  await click(byText('質問を中止', 'ion-button'))
  release(expandTerms)
  await settle()
  expect(call).toHaveBeenCalledOnce()
  expect(await h.count()).toBe(1)
  expect(top().textContent).not.toContain('木曜日')
})

it.each([
  ['山田太郎さんの原稿の納期は？', '鈴木太郎さんの原稿の締め切りは金曜です'],
  ['森悠さんの原稿の納期は？', '悠さんの原稿の締め切りは金曜です'],
  ['森 さんの原稿の納期は？', '大森さんの原稿の締め切りは金曜です'],
  ['A12の原稿の納期は？', 'A12-3の原稿の締め切りは金曜です'],
  ['A12の原稿の納期は？', 'X1-A12の原稿の締め切りは金曜です'],
  ['森さんの原稿の納期は？', '大森さんの原稿の締め切りは金曜です'],
  ['X1-20の原稿の納期は？', 'X1-21の原稿の締め切りは金曜です'],
  ['A-12の原稿の納期は？', 'A-123の原稿の締め切りは金曜です'],
])('preserves explicit names and identifiers even if the model omitted them: %s', async (q, text) => {
  const h = await setup()
  await h.db.segments.add({ sessionId: 'b', at: 40000, text, speaker: 'other' })
  h.transport.replies.push(JSON.stringify({ anchors: ['原稿'], expressions: ['締め切り'] }))
  await expanded(h, q)
  expect(h.transport.calls).toHaveLength(1)
})

it.each(['ですか', '明日', '会議', '約束', '教えて', '先日'])('rejects generic anchor %s', async (anchor) => {
  const h = await setup()
  h.transport.replies.push(JSON.stringify({ anchors: [anchor], expressions: [] }))
  await expanded(h, '先日と明日の会議の約束はいつですか？教えて')
  expect($('[data-testid=history-answer]').textContent).toContain('検索語')
})

it.each([true, false])('uses a nearby reply to match implicit actions without crossing gaps: gap %s', async (gap) => {
  const h = await setup()
  await h.db.sessions.add({ ...session('c'), gaps: gap ? [{ from: 2, to: 3 }] : [] })
  await h.db.segments.bulkAdd([
    { sessionId: 'c', at: 1, text: '秋祭りの資料作りをお願いできますか？', speaker: 'other' },
    { sessionId: 'c', at: 4, text: 'それ、やっときます。', speaker: 'self' },
  ])
  h.transport.replies.push(
    JSON.stringify({ anchors: ['秋祭り', '資料作り'], expressions: ['やっときます'] }),
    '{"sources":[1]}',
  )
  await expanded(h, '秋祭りの資料作りを引き受けた？')
  expect(h.transport.calls).toHaveLength(gap ? 1 : 2)
  if (!gap) expect(JSON.parse(h.transport.calls[1]!.user).passages[0].reply).toContain('やっときます')
})

it.each([1, 2])('reports the actual charge for expanded effort rejection at stage %i', async (stage) => {
  const h = await setup()
  let calls = 0
  vi.spyOn(h.transport, 'complete').mockImplementation(async (req) => {
    if (++calls < stage) return expandTerms
    req.onHistoryEffortRejected?.()
    throw new Error('private')
  })
  await expanded(h)
  expect(await h.count()).toBe(stage)
  expect($('[data-testid=history-answer]').textContent).toContain('今回は' + stage + '回分')
  expect($('[data-testid=history-answer]').textContent).toContain('最大2回')
})

it('does not restart after a glasses exit between expansion and selection', async () => {
  const h = await setup()
  let starts = new AbortController()
  Object.defineProperty(h.env.controller, 'historySignal', { get: () => starts.signal })
  const ask = h.env.controller.askHistory!
  h.env.controller.askHistory = async (...args) => {
    const result = await ask(...args)
    if (result.terms) {
      starts.abort()
      starts = new AbortController()
    }
    return result
  }
  h.transport.replies.push(expandTerms, '{"sources":[1]}')
  await h.open()
  await click($('[data-testid=history-expand]'))
  await vi.waitFor(() => expect(h.transport.calls.length).toBeGreaterThan(0))
  await settle()
  expect(h.transport.calls).toHaveLength(1)
  expect(await h.count()).toBe(1)
  expect(top().textContent).not.toContain('木曜日')
})

it.each([
  ['秋祭りの', '資料作りをお願いします。', ''],
  ['秋祭りの', '資料作りをお願いします。', '来週までにできますか。'],
  ['秋祭りの資料作りを', 'お願いします。', '来週までにできますか。'],
  ['秋祭りの資料 作りを', 'お願いします。', '来週までにできますか。'],
])('checks a split request %s %s and trailing context %s against its reply', async (first, second, extra) => {
  const h = await setup()
  await h.db.sessions.add(session('c'))
  await h.db.segments.bulkAdd([
    { sessionId: 'c', at: 1, text: first, speaker: 'other' },
    { sessionId: 'c', at: 2, text: second, speaker: 'other' },
    ...(extra ? [{ sessionId: 'c', at: 3, text: extra, speaker: 'other' as const }] : []),
    { sessionId: 'c', at: 4, text: 'それ、やっときます。', speaker: 'self' },
  ])
  h.transport.replies.push(
    JSON.stringify({ anchors: ['秋祭り', '資料作り'], expressions: ['やっときます'] }),
    '{"sources":[1]}',
  )
  await expanded(h, '秋祭りの資料作りを引き受けた？')
  expect(h.transport.calls).toHaveLength(2)
  expect(JSON.parse(h.transport.calls[1]!.user).passages).toEqual([
    {
      id: 1,
      speaker: 'other',
      replySpeaker: 'self',
      text: [first, second, extra].filter(Boolean).join('\n'),
      reply: 'それ、やっときます。',
    },
  ])
})

it('retains direct matches when the model leaves out the original expression', async () => {
  const h = await setup()
  h.transport.replies.push(JSON.stringify({ anchors: ['青空展'], expressions: ['納期', '締切'] }), '{"sources":[1]}')
  await expanded(h, h.query)
  expect(h.transport.calls).toHaveLength(2)
  expect(JSON.parse(h.transport.calls[1]!.user).passages).toHaveLength(2)
})
it('skips unavailable segmentation without spending a call', async () => {
  const h = await setup()
  const original = Intl.Segmenter
  try {
    Object.defineProperty(Intl, 'Segmenter', { value: undefined, configurable: true })
    await expanded(h)
    expect(await h.count()).toBe(0)
    expect($('[data-testid=history-answer]').textContent).toContain('この端末')
  } finally {
    Object.defineProperty(Intl, 'Segmenter', { value: original, configurable: true })
  }
})
it('reports a transport exception without blaming search wording or showing errors', async () => {
  const h = await setup()
  vi.spyOn(h.transport, 'complete').mockRejectedValueOnce(new Error('secret'))
  await expanded(h)
  expect($('[data-testid=history-answer]').textContent).not.toMatch(/検索語|secret/)
})
it('does not infer a change of speaker when an assignment is incomplete', async () => {
  const h = await setup()
  await h.db.sessions.update('a', { participants: [{ id: 'local', name: 'テスト担当' }] })
  await h.db.segments.update(1, { participantId: 'local' })
  await h.db.segments.add({ sessionId: 'a', at: 2, speaker: 'other', text: '来週にしましょう' })
  h.transport.replies.push(expandTerms, '{"sources":[1]}')
  await expanded(h)
  const call = h.transport.calls[1]!
  expect(call.user).not.toContain('テスト担当')
  expect(JSON.parse(call.user).passages[0]).toMatchObject({ speaker: 'unknown', replySpeaker: 'other' })
  expect(call.system).toContain('同一人物の可能性')
})

it.each([
  ['山田ゆかりさんの原稿', '鈴木ゆかりさんの原稿', ['原稿'], false],
  ['昨日山田さんの原稿', '山田さんの原稿', ['原稿'], true],
  ['先週佐藤さんの原稿', '佐藤さんの原稿', ['原稿'], true],
  ['資料作りの依頼', '資料 作りの依頼', ['資料作り'], true],
  ['昨日田中さんの原稿', '田中さんの原稿', ['原稿'], true],
  ['明日森さんの原稿', '森さんの原稿', ['原稿'], true],
  ['顧客氏名の変更', '顧客氏名の変更', ['変更'], true],
  ['申請様式の締切', '申請様式の締切', ['締切'], true],
  ['森さんとの会議', '森さんの原稿', ['森さん', '会議'], true],
  ['山田 アリスさんの原稿', '鈴木 アリスさんの原稿', ['原稿'], false],
  ['山田アリスさんの原稿', '鈴木アリスさんの原稿', ['原稿'], false],
  ['山田 アリスさんの原稿', '山田アリスさんの原稿', ['原稿'], true],
  ['山田アリスさんの原稿', '山田　アリスさんの原稿', ['原稿'], true],
  ['山田さくらさんの原稿', '鈴木さくらさんの原稿', ['原稿'], false],
  ['山田 太郎さんの原稿', '鈴木 太郎さんの原稿', ['原稿'], false],
  ['山田　太郎さんの原稿', '山田太郎さんの原稿', ['原稿'], true],
  ['山田太郎さんの原稿', '山田 太郎さんの原稿', ['原稿'], true],
] as const)('keeps specific constraints for %s and %s', (q, text, anchors, expected) => {
  expect(historyMatcher(q, { anchors: [...anchors], expressions: [] })(text)).toBe(expected)
})

it('ranks a reply-qualified request ahead of newer partial matches', async () => {
  const h = await setup()
  await h.db.sessions.add(session('c'))
  await h.db.segments.bulkAdd([
    { sessionId: 'c', at: 1, speaker: 'other', text: '秋祭りの' },
    { sessionId: 'c', at: 2, speaker: 'other', text: '資料作りをお願いします。' },
    { sessionId: 'c', at: 3, speaker: 'self', text: 'それ、やっときます。' },
    { sessionId: 'c', at: 40000, speaker: 'other', text: '秋祭りの資料作りをお願いします。' },
  ])
  const { hits } = await lookup(h.db, '秋祭りの資料作りを引き受けた？', h.abort.signal, {
    anchors: ['秋祭り', '資料作り'],
    expressions: ['やっときます'],
  })
  expect(hits[0]).toMatchObject({ at: 1, score: 1 })
  expect(hits.some((h) => h.at === 40000 && h.score < 1)).toBe(true)
})

it.each([
  ['原稿 田中さん', '田中さんの原稿', '原稿'],
  ['原稿・田中さん', '田中さんの原稿', '原稿'],
  ['ABC社 田中様', '田中様はABC社です', 'ABC社'],
  ['営業部 鈴木さん', '鈴木さんの営業部', '営業部'],
  ['12月3日 森さん', '森さんの約束', '森さん'],
  ['プロジェクト 森さん', '森さんのプロジェクト', 'プロジェクト'],
])('separates a topic from a name in %s', (q, text, anchor) => {
  expect(historyMatcher(q, { anchors: [anchor], expressions: [] })(text)).toBe(true)
})
it.each(['月末', '来年度', '一月', '前回 ', '午後 ', '朝 ', '先日', '先月', '来月', '今朝', '去年', '月曜', '月曜日'])(
  'excludes %s before an honorific',
  (date) => {
    expect(
      historyMatcher(date + '田中さんに何を頼んだ？', { anchors: ['田中さん'], expressions: [] })('田中さんに頼んだ'),
    ).toBe(true)
  },
)
it.each(['ゆい', 'まい', 'ゆうこ', 'しずか', 'はな'])('retains a surname before %s even with split kana', (given) => {
  const match = historyMatcher('田中' + given + 'さんの原稿', { anchors: ['原稿'], expressions: [] })
  expect(match('鈴木' + given + 'さんの原稿')).toBe(false)
  expect(match('田中' + given + 'さんの原稿')).toBe(true)
})

it.each(['gap', 'no matching expression', 'fourth'])(
  'does not qualify an ambiguous multi-line request: %s',
  async (reason) => {
    const h = await setup()
    await h.db.sessions.add({ ...session('c'), gaps: reason === 'gap' ? [{ from: 3, to: 4 }] : [] })
    const lines = ['秋祭りの資料作りを', 'お願いします。', '来週までにできますか。']
    if (reason === 'fourth') lines.push('別件もあります。')
    await h.db.segments.bulkAdd([
      ...lines.map((text, i) => ({ sessionId: 'c', at: i + 1, text, speaker: 'other' as const })),
      {
        sessionId: 'c',
        at: 5,
        text: reason === 'no matching expression' ? 'あとで考えます。' : 'やっときます。',
        speaker: 'self',
      },
    ])
    h.transport.replies.push(JSON.stringify({ anchors: ['秋祭り', '資料作り'], expressions: ['やっときます'] }))
    await expanded(h, '秋祭りの資料作りを引き受けた？')
    expect(h.transport.calls).toHaveLength(1)
    expect(await h.count()).toBe(1)
  },
)

it.each(['今朝', '来月'])('selects only the right surname after %s when the model omits it', (date) => {
  const match = historyMatcher(date + '山田さんの原稿の納期は？', { anchors: ['原稿'], expressions: ['締め切り'] })
  expect(match('山田さんの原稿の締め切りは金曜です')).toBe(true)
  expect(match('鈴木さんの原稿の締め切りは金曜です')).toBe(false)
})
it.each([
  ['原稿をゆうこさんに渡した？', 'ゆうこさんに原稿を渡します', '原稿'],
  ['営業のゆいさんに何を頼んだ？', 'ゆいさんは営業です', '営業'],
  ['部長はゆうこさん', 'ゆうこさんが部長です', '部長'],
])('separates a particle before a kana name: %s', (query, text, topic) => {
  const match = historyMatcher(query, { anchors: [topic], expressions: [] })
  expect(match(text)).toBe(true)
  expect(match('別の人の' + topic)).toBe(false)
})
it('keeps a calendar unit in a surname when it does not follow a number', () => {
  const match = historyMatcher('大月さんの原稿', { anchors: ['原稿'], expressions: [] })
  expect(match('小林さんの原稿')).toBe(false)
  expect(match('大月さんの原稿')).toBe(true)
})

it.each(['さん', '様', '先生'])('does not borrow a surname from another person addressed with %s', (title) => {
  const match = historyMatcher('山田 太郎さんの原稿は？', { anchors: ['原稿'], expressions: [] })
  expect(match('山田' + title + 'から鈴木太郎さんの原稿を受け取った')).toBe(false)
  expect(match('鈴木太郎さんから山田' + title + 'の原稿を受け取った')).toBe(false)
  expect(match('山田' + title + 'から山田太郎さんの原稿を受け取った')).toBe(true)
})

it.each(['after', 'before', 'gap'])('matches the same-speaker commitment with %s context only once', async (place) => {
  const h = await setup()
  await h.db.sessions.add({ ...session('c'), gaps: place === 'gap' ? [{ from: 2, to: 3 }] : [] })
  const lines =
    place === 'before' ? ['引き受けます。', '秋祭りの', '資料作りを。'] : ['秋祭りの', '資料作りを', '引き受けます。']
  await h.db.segments.bulkAdd(lines.map((text, i) => ({ sessionId: 'c', at: i + 1, text, speaker: 'self' as const })))
  h.transport.replies.push(
    JSON.stringify({ anchors: ['秋祭り', '資料作り'], expressions: ['引き受けます'] }),
    '{"sources":[1]}',
  )
  await expanded(h, '秋祭りの資料作りを引き受けた？')
  expect(h.transport.calls).toHaveLength(place === 'gap' ? 1 : 2)
  if (place !== 'gap')
    expect(JSON.parse(h.transport.calls[1]!.user).passages).toEqual([
      { id: 1, speaker: 'self', text: lines.join('\n') },
    ])
})

it.each([
  ['原稿を送ってくれたのはゆうこさん？', 'ゆうこさんが原稿を送ります', '原稿'],
  ['頼んだのはまいさん？', 'まいさんに頼んだ', '頼んだ'],
  ['昨日話したゆいさんの原稿', 'ゆいさんの原稿', '原稿'],
])('leaves a predicate out of the inferred name in %s', (q, text, topic) => {
  const match = historyMatcher(q, { anchors: [topic], expressions: [] })
  expect(match(text)).toBe(true)
  expect(match('別の人に' + topic)).toBe(false)
})
it.each(['木村はるな', '中川とものり', '加藤ののか'])('keeps the initial kana after a possible surname: %s', (name) => {
  const match = historyMatcher(name + 'さんの原稿', { anchors: ['原稿'], expressions: [] })
  expect(match('鈴木' + name.slice(2) + 'さんの原稿')).toBe(false)
  expect(match(name + 'さんの原稿')).toBe(true)
})

it('recognizes a particle when the generated anchor is the name alone', () => {
  const match = historyMatcher('原稿をゆうこさんに渡した？', { anchors: ['ゆうこさん'], expressions: [] })
  expect(match('ゆうこさんに原稿を渡します')).toBe(true)
})

it('accepts enumerated surnames separated by a middle dot', () => {
  const match = historyMatcher('鈴木・山田さんの原稿は？', { anchors: ['原稿'], expressions: [] })
  expect(match('鈴木さんと山田さんが原稿を出した')).toBe(true)
  expect(match('山田さんが原稿を出した')).toBe(false)
})

it.each([
  ['原稿をゆうこさんに渡した？', 'ゆうこ'],
  ['昨日会ったゆうこさん', 'ゆうこ'],
  ['頼んだまいさん', 'まい'],
  ['電話をくれたまいさん', 'まい'],
])('retains a kana name after %s without a model-supplied name or adjacent noun', (phrase, given) => {
  const match = historyMatcher('風鈴展の' + phrase, { anchors: ['風鈴展'], expressions: [] })
  expect(match(given + 'さんに風鈴展の原稿を渡します')).toBe(true)
  expect(match('鈴木さんに風鈴展の原稿を渡します')).toBe(false)
})

it.each([
  'まつした',
  'きのした',
  'もりした',
  'ほんだ',
  'かんだ',
  'はんだ',
  'ほった',
  'はった',
  'ひなた',
  'ゆうた',
  'わたなべ',
])('retains %s before a kana honorific', (name) => {
  for (const title of ['さん', 'ちゃん', '先生', '様']) {
    const match = historyMatcher('風鈴展の' + name + title + 'の件', { anchors: ['風鈴展'], expressions: [] })
    expect(match('鈴木さんに風鈴展の資料を渡す')).toBe(false)
    expect(match(name + title + 'に風鈴展の資料を渡す')).toBe(true)
  }
})
it.each(['会った ', '話した', '見た', '来た', '書いた', '決めた', '言われた'])(
  'separates %s from a following given name',
  (verb) => {
    const match = historyMatcher('風鈴展で' + verb + 'ゆうこさん', { anchors: ['風鈴展'], expressions: [] })
    expect(match('ゆうこさんと風鈴展へ行く')).toBe(true)
    expect(match('太郎さんと風鈴展へ行く')).toBe(false)
  },
)

it.each(['担当する先生', '担当した先生', '会った先生', '言われた先生', 'お世話になった先生'])(
  'does not require the predicate in %s as a name',
  (phrase) => {
    const match = historyMatcher('風鈴展を' + phrase + 'は？', { anchors: ['風鈴展'], expressions: [] })
    expect(match('風鈴展の担当は山田先生です')).toBe(true)
  },
)
it.each([
  ['ほった', 'ゆうこ'],
  ['ほんだ', 'みき'],
  ['はんだ', 'はなこ'],
])('preserves the kana surname %s before a space and %s', (family, given) => {
  const match = historyMatcher('風鈴展の' + family + ' ' + given + 'さん', { anchors: ['風鈴展'], expressions: [] })
  expect(match('風鈴展の鈴木' + given + 'さん')).toBe(false)
  expect(match('風鈴展の' + family + ' ' + given + 'さん')).toBe(true)
})
it.each(['山田 と 田中さんの風鈴展', '風鈴展 は 田中さん？', '風鈴展　が　田中さんの担当？'])(
  'does not require isolated particles in %s',
  (query) => {
    const match = historyMatcher(query, { anchors: ['風鈴展'], expressions: [] })
    expect(match('田中さんに風鈴展の資料を渡す')).toBe(true)
    expect(match('鈴木さんに風鈴展の資料を渡す')).toBe(false)
  },
)

it.each(['について', 'に関して', 'に対して', 'によって', 'にとって', 'として'])(
  'separates %s before a kana name',
  (particle) => {
    const match = historyMatcher('風鈴展' + particle + 'ゆうこさんに何を頼んだ？', {
      anchors: ['風鈴展'],
      expressions: ['お願い'],
    })
    expect(match('ゆうこさんに風鈴展の資料作りをお願いしました。')).toBe(true)
    expect(match('まいさんに風鈴展の資料作りをお願いしました。')).toBe(false)
  },
)

it('retains より inside a given name after a surname', () => {
  const match = historyMatcher('風鈴展の山田よりこさんの件', { anchors: ['風鈴展'], expressions: [] })
  expect(match('山田よりこさんの風鈴展')).toBe(true)
  expect(match('鈴木よりこさんの風鈴展')).toBe(false)
})

it.each(['山田よりこ', '田中からん'])('keeps %s together even when the surname alone is supplied', (full) => {
  const family = full.slice(0, 2)
  const match = historyMatcher(full + 'さんの原稿', { anchors: [family], expressions: [] })
  expect(match(full + 'さんの原稿')).toBe(true)
  expect(match(family + 'さんと鈴木' + full.slice(2) + 'さんの原稿')).toBe(false)
})

it.each(['から', 'まで', 'より'])('separates %s with an explicit following name', (particle) => {
  const match = historyMatcher('風鈴展' + particle + 'ゆうこさんに何を頼んだ？', {
    anchors: ['風鈴展', 'ゆうこさん'],
    expressions: ['お願い'],
  })
  expect(match('ゆうこさんに風鈴展の資料作りをお願いしました。')).toBe(true)
  expect(match('まいさんに風鈴展の資料作りをお願いしました。')).toBe(false)
})
it.each(['山田よりこ', '山田より子'])('ignores a later unrelated anchor when parsing %s', (full) => {
  const match = historyMatcher(full + 'さんと鈴木さん', { anchors: ['山田', '鈴木さん'], expressions: [] })
  expect(match(full + 'さんと鈴木さん')).toBe(true)
  expect(match('山田さんと佐藤' + full.slice(2) + 'さんと鈴木さん')).toBe(false)
})

it.each([
  'では',
  'でも',
  'って',
  'とか',
  'など',
  'なら',
  'だけ',
  'しか',
  'についても',
  'に関する',
  'に対する',
  'をめぐって',
  '経由で',
  '向けに',
  'にかんして',
  'にたいして',
])('separates topic marker %s even across tokens', (marker) => {
  const match = historyMatcher('風鈴展' + marker + 'ゆうこさんに何を頼んだ？', {
    anchors: ['では', 'でも', 'についても'].includes(marker) ? ['風鈴展', 'ゆうこさん'] : ['風鈴展'],
    expressions: ['お願い'],
  })
  expect(match('ゆうこさんに風鈴展の資料作りをお願いしました。')).toBe(true)
  expect(match('まいさんに風鈴展の資料作りをお願いしました。')).toBe(false)
})

it('keeps a short marker before a title as a possible name', () => {
  const match = historyMatcher('風鈴展ならさん', { anchors: ['風鈴展'], expressions: [] })
  expect(match('風鈴展ならさん')).toBe(true)
  expect(match('風鈴展の別人さん')).toBe(false)
})

it.each([
  ['について', 'もり'],
  ['にとって', 'はるな'],
  ['向けに', 'はなこ'],
  ['で', 'はなこ'],
  ['で', 'もえ'],
])('keeps the ambiguous initial after %s in %s', (marker, person) => {
  const match = historyMatcher('風鈴展' + marker + person + 'さん', { anchors: ['風鈴展'], expressions: [] })
  expect(match(person + 'さんと風鈴展')).toBe(true)
  expect(match(person.slice(1) + 'さんと風鈴展')).toBe(false)
})
it.each(['から', 'まで', 'より'])('splits %s before whitespace after a topic', (marker) => {
  const match = historyMatcher('風鈴展' + marker + ' ゆうこさん', { anchors: ['風鈴展'], expressions: [] })
  expect(match('ゆうこさんと風鈴展')).toBe(true)
  expect(match('太郎さんと風鈴展')).toBe(false)
})
it.each(['もりさん', 'はるなさん', 'もさん'])('protects %s after a compound marker', (person) => {
  const match = historyMatcher('風鈴展について' + person, { anchors: ['風鈴展', person], expressions: [] })
  expect(match(person + 'と風鈴展')).toBe(true)
  expect(match('りさんと風鈴展')).toBe(false)
})

it.each(['について', 'についても', 'では', 'でも'])('protects a title immediately following %s', (marker) => {
  const question = '風鈴展' + marker + 'さん'
  const match = historyMatcher(question, { anchors: ['風鈴展'], expressions: [] })
  expect(match(question)).toBe(true)
  expect(match('風鈴展の田中さん')).toBe(false)
})

it.each(['やまだ太郎', 'やまだタロウ', 'やまだ太郎一郎', 'きのした太郎'])(
  'requires the whole mixed name %s',
  (full) => {
    const match = historyMatcher(full + 'さんの原稿の納期は？', { anchors: ['原稿'], expressions: ['締め切り'] })
    expect(match('鈴木' + full.replace(/^\p{sc=Hiragana}+/u, '') + 'さんの原稿の締め切りは金曜です')).toBe(false)
    expect(match(full + 'さんの原稿の締め切りは金曜です')).toBe(true)
  },
)

it.each(['same', 'gap', 'speaker', 'far'])('checks neutral middle speech with %s proximity', async (reason) => {
  const h = await setup()
  await h.db.sessions.add({ ...session('c'), gaps: reason === 'gap' ? [{ from: 2, to: 3 }] : [] })
  const lines = ['秋祭りの', 'ええと、', '資料作りを引き受けます。']
  await h.db.segments.bulkAdd(
    lines.map((text, i) => ({
      sessionId: 'c',
      at: reason === 'far' && i === 2 ? 60000 : i + 1,
      text,
      speaker: reason === 'speaker' && i === 1 ? ('other' as const) : ('self' as const),
    })),
  )
  h.transport.replies.push(
    JSON.stringify({ anchors: ['秋祭り', '資料作り'], expressions: ['引き受けます'] }),
    '{"sources":[1]}',
  )
  await expanded(h, '秋祭りの資料作りを引き受けた？')
  expect(h.transport.calls).toHaveLength(reason === 'same' ? 2 : 1)
  if (reason === 'same')
    expect(JSON.parse(h.transport.calls[1]!.user).passages).toEqual([
      { id: 1, speaker: 'self', text: lines.join('\n') },
    ])
})

it.each(['この', 'きのう', '風鈴展で', 'さっきの'])('does not attach %s to a Han name', (prefix) => {
  expect(historyMatcher(prefix + '田中さんの原稿', { anchors: ['原稿'], expressions: [] })('田中さんの原稿')).toBe(true)
})

it.each(['では', 'については', 'についても'])('uses a complete bare name after %s', (marker) => {
  const match = historyMatcher('風鈴展' + marker + 'ゆうこさん', { anchors: ['風鈴展', 'ゆうこ'], expressions: [] })
  expect(match('ゆうこさんと風鈴展')).toBe(true)
  expect(match('ゆうこ様と風鈴展')).toBe(false)
})

it.each(['first', 'last'])('finds a paraphrase-only %s line across neutral speech once', async (place) => {
  const h = await setup()
  await h.db.sessions.add(session('c'))
  const lines = ['やっときます。', 'ええと、', '秋祭りの資料作りを。']
  if (place === 'last') lines.reverse()
  await h.db.segments.bulkAdd(lines.map((text, i) => ({ sessionId: 'c', at: i + 1, text, speaker: 'self' as const })))
  h.transport.replies.push(
    JSON.stringify({ anchors: ['秋祭り', '資料作り'], expressions: ['やっときます'] }),
    '{"sources":[1]}',
  )
  await expanded(h, '秋祭りの資料作りを引き受けた？')
  expect(h.transport.calls).toHaveLength(2)
  expect(JSON.parse(h.transport.calls[1]!.user).passages).toEqual([{ id: 1, speaker: 'self', text: lines.join('\n') }])
})

it.each(
  'まだ もう また いつも さっき どの ほかの おととい こんど それから うちの みんなの わたしの きょうの でんわした しょうかいした'.split(
    ' ',
  ),
)('separates common kana modifier %s from a named person', (prefix) => {
  const match = historyMatcher(prefix + '田中さんに資料を送ってない？', { anchors: ['資料'], expressions: [] })
  expect(match('田中さんに資料を送ります')).toBe(true)
  expect(match('鈴木さんに資料を送ります')).toBe(false)
})
it('keeps an independent keyword after a kana modifier', () => {
  const match = historyMatcher('もう原稿 田中さん', { anchors: ['原稿'], expressions: [] })
  expect(match('田中さんの原稿')).toBe(true)
  expect(match('鈴木さんの原稿')).toBe(false)
})
it.each(['は', 'も'])('uses a bare name after a separately segmented %s', (particle) => {
  const match = historyMatcher('風鈴展で ' + particle + 'ゆうこさん', {
    anchors: ['風鈴展', 'ゆうこ'],
    expressions: [],
  })
  expect(match('ゆうこさんの風鈴展')).toBe(true)
  expect(match('ゆうこ様の風鈴展')).toBe(false)
})

it('rejects a credential in saved speech before reservation', async () => {
  const { db, transport, find, cfg, abort } = await setup()
  await db.segments.add({ sessionId: 'a', at: 23, speaker: 'other', text: '合成案件 ' + FAKE_STT_KEY })
  const result = await answerHistory(cfg, '合成案件', await find('合成案件'), abort.signal)
  expect(result.message).toContain('キー')
  expect(transport.calls).toHaveLength(0)
  expect(await db.usage.count()).toBe(0)
})
