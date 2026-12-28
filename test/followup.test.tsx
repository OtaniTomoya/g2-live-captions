// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { mailDraft, makeDraft, recentSpeech } from '../src/followup'
import { TranscriptStore } from '../src/transcript/store'
import { StubTransport, session } from './helpers/lifecycle'
import { $, click, FAKE_STT_KEY, harness, input, top } from './helpers/ui'

it('passes only the visible draft as the body with no recipient or extra headers', () => {
  const text = '本文🎶+ &bcc=other?cc=%0A#x\r\nSubject: テスト\r別の行\n最後'
  const url = new URL(mailDraft(text)!)
  expect(url.protocol).toBe('mailto:')
  expect(url.pathname + url.hash).toBe('')
  expect([...url.searchParams]).toEqual([['body', text.replace(/\r\n?|\n/g, '\r\n')]])
  expect(mailDraft('a'.repeat(1987))).toHaveLength(2000)
  for (const value of ['a'.repeat(1988), 'あ'.repeat(221), '　', '\ud800', 'a\0']) expect(mailDraft(value)).toBeNull()
})
const reply = (turn = 1, quote = '木曜') =>
  JSON.stringify({ points: [{ kind: 'decision', text: '木曜日です。', sources: [{ turn, quote }] }] })
const verdict = (result: string) => JSON.stringify({ verdicts: [{ point: 1, result }] })
async function setup() {
  const h = await harness()
  const { db, store, env } = h
  const transport = new StubTransport()
  await db.sessions.add({ ...session('s'), endedAt: 30000, transcriptRevision: 1, title: 'private-title' })
  await db.segments.add({ sessionId: 's', text: '火曜', editedText: '木曜', at: 1000, speaker: 'self' })
  const deps = { db, transport, getSettings: vi.fn(() => store.get().settings), now: () => 10000, savingAI: undefined }
  env.controller.makeDraft = (r, s, p) => makeDraft(deps, r, s, p)
  const run = () => makeDraft(deps, { sessionId: 's', revision: 1 }, new AbortController().signal, () => {})
  return { ...h, transport, run, deps }
}
it('uses the actions model, excludes the old text and title and never publishes a recap', async () => {
  const { db, run, transport } = await setup()
  transport.replies.push(reply(), verdict('supported'))
  const result = await run()
  expect(result.draft?.sources).toEqual([{ line: 1, at: 1000, quote: '木曜' }])
  for (const call of transport.calls) {
    expect(call).toMatchObject({ kind: 'action', use: 'actions', singleAttempt: 'recap', maxTokens: 4096 })
    expect(call.user).not.toMatch(/火曜|private-title/)
    expect(call.receipt?.settle).toBeTypeOf('function')
  }
  expect((await db.usage.toArray())[0]?.llmCalls).toBe(2)
  expect((await db.sessions.get('s'))?.llmCalls).toBe(0)
  expect(await db.recaps.count()).toBe(0)
})
it.each(['revision', 'settings', 'missing', 'conflict', 'unsupported', 'off'])(
  'rejects %s without automatic replay',
  async (reason) => {
    const { db, run, transport, deps } = await setup()
    if (reason === 'off') deps.getSettings().display.showSupport = false
    vi.spyOn(transport, 'complete').mockImplementationOnce(async () => {
      if (reason === 'revision') await db.sessions.update('s', { transcriptRevision: 2 })
      if (reason === 'settings') {
        const changed = { ...deps.getSettings() }
        deps.getSettings.mockReturnValue(changed)
      }
      return reason === 'missing' ? reply(1, '捏造') : reply()
    })
    transport.replies.push(verdict(reason === 'conflict' ? 'conflict' : 'unrelated'))
    const result = await run()
    expect(result.draft).toBeUndefined()
    expect(result.spent).toBe(reason === 'off' ? 0 : reason === 'conflict' || reason === 'unsupported' ? 2 : 1)
  },
)
it('refuses a late correction across windows even when the extraction and merge agree', async () => {
  const { db, run, transport } = await setup()
  await db.segments.bulkAdd(
    Array.from({ length: 200 }, (_, i) => ({
      sessionId: 's',
      at: 1100 + i,
      text: i === 199 ? '木曜は中止' : '別の話題',
      speaker: 'other' as const,
    })),
  )
  transport.replies.push(reply(), reply(201, '木曜は中止'), reply(), verdict('supported'), verdict('conflict'))
  const result = await run()
  expect(result.spent).toBe(5)
  expect(result.draft).toBeUndefined()
})
it('copies only edited text, handles denial and allows recovery from a stalled write', async () => {
  const { env, store, transport } = await setup()
  transport.replies.push(reply(), verdict('supported'))
  const copy = vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('private'))
  await store.refreshSessions()
  env.nav.selectTab('sessions')
  await vi.waitFor(() => expect($('[data-session]')).toBeTruthy())
  await click($('[data-session]'))
  await vi.waitFor(() => expect($('[data-testid=create-draft]')).toBeTruthy())
  await click($('[data-testid=create-draft]'))
  await vi.waitFor(() => expect($('[data-testid=draft-body]')).toBeTruthy())
  expect(copy).not.toHaveBeenCalled()
  await input($('[data-testid=draft-body]'), '手直し')
  await click($('[data-testid=copy-draft]'))
  expect(copy).toHaveBeenCalledWith('手直し')
  expect(top().textContent).toContain('コピーできません')
  let release = () => {}
  copy.mockImplementationOnce(
    () =>
      new Promise<void>((r) => {
        release = r
      }),
  )
  await click($('[data-testid=copy-draft]'))
  expect($('[data-testid=release-export]')).toBeTruthy()
  release()
  await vi.waitFor(() => expect(top().textContent).toContain('コピーしました'))
  transport.replies.push(reply(), verdict('supported'))
  await click($('[data-testid=create-draft]'))
  await vi.waitFor(() => expect(top().textContent).not.toContain('コピーしました'))
  copy.mockRestore()
})
it('never joins across a gap or truncates a turn to meet the live limit', () => {
  const t = new TranscriptStore()
  t.addFinal('前の議題', 'self', 0, 1)
  t.markGap(1, 2)
  expect(recentSpeech(t, 's')).toEqual([])
  t.addFinal('次の議題', 'other', 2, 3)
  expect(recentSpeech(t, 's').map((s) => s.text)).toEqual(['次の議題'])
  t.addFinal('あ'.repeat(1500), 'self', 3, 4)
  t.addFinal('い'.repeat(1500), 'self', 4, 5)
  t.setPartial('未確定', 'self', 5)
  expect(recentSpeech(t, 's').map((s) => s.id)).toEqual([3, 4])
})
it('guards mail handoff and transfers only the user-edited body on explicit click', async () => {
  const { env, store, transport } = await setup()
  const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {})
  try {
    transport.replies.push(reply(), verdict('supported'))
    await store.refreshSessions()
    env.nav.selectTab('sessions')
    await vi.waitFor(() => expect($('[data-session]')).toBeTruthy())
    await click($('[data-session]'))
    await vi.waitFor(() => expect($('[data-testid=create-draft]')).toBeTruthy())
    await click($('[data-testid=create-draft]'))
    await vi.waitFor(() => expect($('[data-testid=draft-body]')).toBeTruthy())
    await input($('[data-testid=draft-body]'), '編集&cc=本文')
    const release = env.controller.holdStarts!()!
    await click($('[data-testid=mail-draft]'))
    expect(assign).not.toHaveBeenCalled()
    expect(top().textContent).toContain('終わってから')
    release()
    await click($('[data-testid=mail-draft]'))
    expect(assign).toHaveBeenCalledExactlyOnceWith(mailDraft('編集&cc=本文'))
    const again = env.controller.holdStarts!()
    expect(again).toBeTypeOf('function')
    again?.()
  } finally {
    assign.mockRestore()
  }
})
it.each(['supported', 'conflict'])('allows an empty window and still checks it for conflicts: %s', async (result) => {
  const { db, run, transport } = await setup()
  await db.segments.bulkAdd(
    Array.from({ length: 200 }, (_, i) => ({
      sessionId: 's',
      at: 1100 + i,
      text: i === 199 ? '木曜に決定' : '雑談',
      speaker: 'other' as const,
    })),
  )
  transport.replies.push(
    '{"points":[]}',
    reply(201),
    reply(201),
    verdict(result === 'conflict' ? 'conflict' : 'unrelated'),
    verdict('supported'),
  )
  const r = await run()
  expect(r.spent).toBe(result === 'conflict' ? 4 : 5)
  expect(!!r.draft).toBe(result === 'supported')
})
it('does not create a greeting-only message', async () => {
  const { run, transport } = await setup()
  transport.replies.push('{"points":[]}')
  expect(await run()).toMatchObject({ spent: 1, message: expect.stringContaining('材料') })
})
it('honors the resume cursor and the 200-row limit', () => {
  const t = new TranscriptStore()
  for (let i = 1; i <= 201; i++) t.addFinal('項目', 'self', i, i + 1, i)
  expect(recentSpeech(t, 's', 200).map((s) => s.id)).toEqual([201])
  expect(recentSpeech(t, 's')).toHaveLength(200)
})
async function openConversation() {
  const h = await setup()
  await h.store.refreshSessions()
  h.env.nav.selectTab('sessions')
  await vi.waitFor(() => expect($('[data-session]')).toBeTruthy())
  await click($('[data-session]'))
  await vi.waitFor(() => expect($('[data-testid=create-draft]')).toBeTruthy())
  return h
}
it.each(['pagehide', 'tab', 'back'])('discards late replies after %s', async (why) => {
  const h = await openConversation()
  let resolve = () => {}
  const request = vi.spyOn(h.transport, 'complete').mockImplementationOnce(
    () =>
      new Promise<string>((r) => {
        resolve = () => r(reply())
      }),
  )
  await click($('[data-testid=create-draft]'))
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
  if (why === 'pagehide') window.dispatchEvent(new Event('pagehide'))
  if (why === 'tab') h.env.nav.selectTab('home')
  if (why === 'back') h.env.nav.pop()
  await vi.waitFor(() => expect(request.mock.calls[0]![1].aborted).toBe(true))
  resolve()
  await new Promise((r) => setTimeout(r, 30))
  expect(request).toHaveBeenCalledOnce()
  expect(top().querySelector('[data-testid=draft-body]')).toBeNull()
  expect((await h.db.usage.toArray())[0]!.llmCalls).toBe(1)
})
it('cannot clear the second lock by completing the abandoned copy', async () => {
  const h = await openConversation()
  h.transport.replies.push(reply(), verdict('supported'))
  await click($('[data-testid=create-draft]'))
  await vi.waitFor(() => expect($('[data-testid=draft-body]')).toBeTruthy())
  const finish: (() => void)[] = []
  const copy = vi
    .spyOn(navigator.clipboard, 'writeText')
    .mockImplementation(() => new Promise<void>((r) => finish.push(r)))
  try {
    await click($('[data-testid=copy-draft]'))
    await click($('[data-testid=release-export]'))
    await input($('[data-testid=draft-body]'), '再編集')
    await click($('[data-testid=copy-draft]'))
    expect(copy).toHaveBeenCalledTimes(2)
    finish[0]!()
    await Promise.resolve()
    expect($('[data-testid=release-export]')).toBeTruthy()
    expect(top().textContent).not.toContain('コピーしました')
    finish[1]!()
    await vi.waitFor(() => expect(top().textContent).toContain('コピーしました'))
  } finally {
    copy.mockRestore()
  }
})
it('takes only complete recognition results when a long final spans rows', () => {
  const t = new TranscriptStore()
  t.addFinal('あ'.repeat(2500), 'self', 1, 2)
  expect(
    recentSpeech(t, 's')
      .map((s) => s.text)
      .join(''),
  ).toHaveLength(2500)
  t.addFinal('い'.repeat(2000), 'self', 3, 4)
  expect(recentSpeech(t, 's').map((s) => s.text)).toEqual(['い'.repeat(2000)])
  t.addFinal('う'.repeat(3001), 'self', 5, 6)
  expect(recentSpeech(t, 's')).toEqual([])
})
it('discards a reply delayed by suspension beyond the deadline before any more reservations', async () => {
  const { run, transport } = await setup()
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  try {
    vi.spyOn(transport, 'complete').mockImplementationOnce(async () => {
      clock.mockReturnValue(now + 90001)
      return reply()
    })
    const r = await run()
    expect(r.spent).toBe(1)
    expect(r.message).toContain('応答がありません')
    expect(r.draft).toBeUndefined()
  } finally {
    clock.mockRestore()
  }
})

it('drops a partial final at the 200-row boundary despite room in the character budget', () => {
  const t = new TranscriptStore()
  t.addFinal('あ'.repeat(2001), 'self', 1, 2)
  for (let i = 0; i < 199; i++) t.addFinal('後', 'other', i + 3, i + 4)
  expect(recentSpeech(t, 's').map((r) => r.text)).toEqual(Array(199).fill('後'))
})

it.each(['frozen', 'elapsed'])('rejects a stale reply with a %s timer after a clock change', async (timer) => {
  const { run, transport } = await setup()
  const elapsed = vi.spyOn(performance, 'now').mockReturnValue(100)
  const wall = vi.spyOn(Date, 'now').mockReturnValue(100000)
  try {
    vi.spyOn(transport, 'complete').mockImplementationOnce(async () => {
      if (timer === 'elapsed') elapsed.mockReturnValue(90101)
      wall.mockReturnValue(timer === 'elapsed' ? 100001 : 50000)
      return reply()
    })
    expect(await run()).toMatchObject({ spent: 1, message: expect.stringContaining('応答がありません') })
  } finally {
    elapsed.mockRestore()
    wall.mockRestore()
  }
})
it('keeps live speaker codes out of drafts without assuming a phone roster', async () => {
  const { deps, transport } = await setup()
  transport.replies.push(reply(), verdict('supported'))
  const result = await makeDraft(
    deps,
    {
      rows: [{ sessionId: 'live', id: 1, text: '木曜', at: 10, speaker: 'self' }],
      active: () => true,
      remaining: () => 2,
      reserve: async () => null,
    },
    new AbortController().signal,
    () => {},
  )
  expect(result.draft?.body).toContain('木曜日です。')
  expect(transport.calls).toHaveLength(2)
  for (const c of transport.calls) {
    expect(c.system).not.toContain('画面の話者番号')
    expect(c.system).toContain('画面用ラベル（自分、相手、話者N）を人の呼称に使わない')
    expect(c.system).toContain('下書き本文に話者番号や内部記号を書かない')
  }
  expect(transport.calls[1]!.system).toContain(
    '話者番号・内部記号・画面用ラベルを本文で人の呼称として使った場合はconflict',
  )
  expect(transport.calls[1]!.system).toContain('相手先')
})

it('rejects a credential in saved speech before reservation', async () => {
  const { db, transport, run } = await setup()
  await db.segments.add({ sessionId: 's', at: 23, speaker: 'other', text: '合成案件 ' + FAKE_STT_KEY })
  const result = await run()
  expect(result.message).toContain('キー')
  expect(transport.calls).toHaveLength(0)
  expect(await db.usage.count()).toBe(0)
})

it('uses a continuous microphone suffix after excluded tab speech for drafts and agent previews', () => {
  const t = new TranscriptStore()
  t.addFinal('予約します', 'self', 0, 1, 1)
  t.addFinal('取り消してください', 'other', 1, 2, 2, 'tab')
  expect(recentSpeech(t, 's')).toEqual([])
  t.addFinal('別の議題', 'other', 2, 3, 3)
  expect(recentSpeech(t, 's').map((row) => row.text)).toEqual(['別の議題'])
})
