// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import * as storage from '../src/db'
import { deleteSession, saveTranscript, usageOn } from '../src/db'
import { generateRecap } from '../src/recap-job'
import { StubTransport, session } from './helpers/lifecycle'
import { FAKE_STT_KEY, harness } from './helpers/ui'
import cases from './recap-cases.json'

const result = (turn: number, quote: string) =>
  JSON.stringify({ points: [{ kind: 'decision', text: '提出は木曜14時', sources: [{ turn, quote }] }] })
const support = JSON.stringify({ verdicts: [{ point: 1, result: 'supported' }] })
const unrelated = JSON.stringify({ verdicts: [{ point: 1, result: 'unrelated' }] })
const response = result(7, '木曜の14時')
async function setup(long = false) {
  const { db, store } = await harness()
  const transport = new StubTransport()
  let settings = store.get().settings
  const abort = new AbortController()
  const cfg = { db, getSettings: () => settings, now: () => 1000, transport, savingAI: vi.fn(() => false) }
  await db.sessions.add({ ...session('s'), title: 'private-title', endedAt: 20000 })
  await db.segments.bulkAdd(
    cases.short.map((row) => ({ ...row, speaker: row.speaker as 'self' | 'other' | 'unknown', sessionId: 's' })),
  )
  if (long)
    await db.segments.bulkAdd(
      Array.from({ length: 194 }, (_, i) => ({
        sessionId: 's',
        at: 11000 + i,
        text: '次の話題',
        speaker: 'self' as const,
      })),
    )
  const request = {
    sessionId: 's',
    generation: undefined,
    settingsVersion: 0,
    revision: 0,
    templateId: 'general',
    style: '標準' as const,
  }
  const run = (progress = (_spent: number, _total: number) => {}) => generateRecap(cfg, request, abort.signal, progress)
  return {
    cfg,
    db,
    transport,
    abort,
    run,
    change: () => {
      settings = { ...settings }
    },
    count: async () => (await usageOn(db, 1000)).llmCalls,
  }
}
it('uses only corrected speech, stores anchors, and charges daily usage', async () => {
  const { db, run, transport, count } = await setup()
  transport.replies.push(response, support)
  expect(await run()).toMatchObject({ ok: true, spent: 2 })
  expect(transport.calls[0]).toMatchObject({ kind: 'summary', use: 'summary', singleAttempt: 'recap', maxTokens: 4096 })
  for (const text of ['private-title', ...cases.expected.neverInPrompt])
    expect(transport.calls[0]?.user).not.toContain(text)
  expect((await db.recaps.get('s'))?.points[0]?.sources).toEqual([{ id: 97, start: 0, quote: '木曜の14時' }])
  expect(await count()).toBe(2)
  await transport.calls[0]?.receipt?.settle?.(0.01)
  await transport.calls[1]?.receipt?.settle?.(0.02)
  expect((await usageOn(db, 1000)).costUsd).toBe(0.03)
  expect((await db.sessions.get('s'))?.llmCalls).toBe(0)
})
it.each(['abort', 'change', 'saving'] as const)('prevents dispatch after reservation on %s', async (reason) => {
  const { run, change, abort, count, transport, cfg } = await setup()
  expect(
    (
      await run(() => {
        if (reason === 'abort') abort.abort()
        else if (reason === 'change') change()
        else cfg.savingAI.mockReturnValue(true)
      })
    ).spent,
  ).toBe(1)
  expect(await count()).toBe(1)
  expect(transport.calls).toHaveLength(0)
})
it.each(['edit', 'erase', 'provider', 'invalid'] as const)('stops a multi-step request after %s', async (reason) => {
  const { run, db, transport, change } = await setup(true)
  vi.spyOn(transport, 'complete').mockImplementation(async () => {
    if (reason === 'edit') await saveTranscript(db, 's', 0, [], [{ id: 97, editedText: '未定' }], () => true)
    if (reason === 'erase') await deleteSession(db, 's')
    if (reason === 'provider') change()
    return reason === 'invalid' ? result(7, '金曜の10時') : response
  })
  expect((await run()).spent).toBe(1)
  expect(transport.complete).toHaveBeenCalledTimes(1)
  expect(await db.recaps.count()).toBe(0)
})
it('preflights the full cost, uses distinct receipts for both windows and synthesis', async () => {
  const { cfg, run, transport, count } = await setup(true)
  cfg.getSettings().caps.dailyCalls = 2
  expect((await run()).spent).toBe(0)
  cfg.getSettings().caps.dailyCalls = 5
  transport.replies.push(response, result(201, '次の話題'), response, support, unrelated)
  expect(await run()).toMatchObject({ spent: 5, ok: true })
  expect(await count()).toBe(5)
  expect(new Set(transport.calls.map((c) => c.receipt)).size).toBe(5)
})
it('sends only the description and requires explicit template save', async () => {
  const { cfg, abort, transport, db } = await setup()
  const draft = { name: '面談', guidance: '要点を整理' }
  transport.replies.push(JSON.stringify(draft))
  const request = { description: '面談用', settingsVersion: 0 }
  expect(await generateRecap(cfg, request, abort.signal, () => {})).toMatchObject({ draft, spent: 1 })
  expect(transport.calls[0]?.user).toBe(JSON.stringify({ description: '面談用' }))
  expect(await db.recapSettings.count()).toBe(0)
  cfg.getSettings().display.showMinutes = false
  expect((await generateRecap(cfg, request, abort.signal, () => {})).spent).toBe(0)
})

import { currentSources, lookup } from '../src/history'
import { sessionDocument, sessionText } from '../src/ui/format'
import { RecapPreferences } from '../src/ui/recap'
import { $, click, input, ion, settle, top } from './helpers/ui'

it('generates from the detail page, searches locally, exports, and invalidates earlier results', async () => {
  const h = await harness()
  const { env, db, store } = h
  const transport = new StubTransport()
  transport.replies.push(response, support)
  env.controller.generateRecap = (r, s, p) =>
    generateRecap(
      { db, getSettings: () => store.get().settings, transport, now: () => 1000, savingAI: undefined },
      r,
      s,
      p,
    )
  const saved = { ...session('s'), endedAt: 20000 }
  await db.sessions.add(saved)
  await db.segments.bulkAdd(
    cases.short.map((row) => ({ ...row, speaker: row.speaker as 'self' | 'other' | 'unknown', sessionId: 's' })),
  )
  await store.refreshSessions()
  env.nav.selectTab('sessions')
  await vi.waitFor(() => expect($('[data-session]')).toBeTruthy())
  await click($('[data-session]'))
  await vi.waitFor(() => expect($('[data-testid=recap-generate]')).toBeTruthy())
  await click($('[data-testid=recap-generate]'))
  await vi.waitFor(() => expect(top().textContent).toContain('提出は木曜14時'))
  expect(top().textContent).toContain('「木曜の14時」')
  expect(top().textContent).toContain('未編集')
  const recap = await db.recaps.get('s')
  const segments = await db.segments.toArray()
  expect(sessionText(saved, segments, [], [], false, recap)).toContain('提出は木曜14時')
  expect(sessionDocument(saved, segments, [], [], false, recap).sections[0]?.lines.join('')).toContain('提出は木曜14時')
  const result = await lookup(db, '提出は木曜14時', new AbortController().signal)
  expect(result.candidates.every((c) => c.kind === 'speech')).toBe(true)
  const hits = result.hits.filter((h) => h.kind === 'recap')
  expect(hits.length).toBe(1)
  expect(await currentSources(db, hits)).toHaveLength(1)
  await db.recaps.update('s', { generation: 'other' })
  expect(await currentSources(db, hits)).toHaveLength(0)
})
it('creates custom templates, persists mode preferences and removes deleted defaults', async () => {
  const { db, env } = await harness()
  env.nav.push(<RecapPreferences />)
  await settle()
  await vi.waitFor(() => expect($('[data-testid=template-add]')).toBeTruthy())
  await click($('[data-testid=template-add]'))
  await input($('[data-testid=template-name]'), '課題分析')
  await input($('[data-testid=template-guidance]'), '未決の論点を列挙')
  await click($('[data-testid=template-save]'))
  const prefs = () => db.recapSettings.get('preferences')
  await vi.waitFor(async () => expect((await prefs())?.custom[0]?.name).toBe('課題分析'))
  const id = (await prefs())?.custom[0]?.id
  await ion($('[data-testid=recap-template]'), 'ionChange', { value: id })
  await vi.waitFor(async () => expect((await prefs())?.defaults[0]?.templateId).toBe(id))
  await click($('ion-button[color=danger]'))
  await vi.waitFor(async () => expect((await prefs())?.custom).toHaveLength(0))
  expect((await prefs())?.defaults).toHaveLength(0)
})

import { configured, disabled } from './helpers/ui'

it('allows an explicitly keyless custom summary provider', async () => {
  const settings = configured()
  const provider = settings.llmProviders[0]!
  provider.presetId = 'custom'
  provider.endpoint.apiKey = ''
  const { env } = await harness(settings)
  env.controller.generateRecap = async () => ({ spent: 0, message: '' })
  env.nav.push(<RecapPreferences />)
  await vi.waitFor(() => expect($('[data-testid=template-add]')).toBeTruthy())
  await click($('[data-testid=template-add]'))
  await input($('ion-textarea'), '会議')
  expect(disabled($('ion-button[fill=clear]'))).toBe(false)
})
it('shows a previously accepted action in place and distinguishes the edited version across views', async () => {
  const { store, db, env } = await harness()
  const saved = { ...session('s'), transcriptRevision: 1, endedAt: 10 }
  await db.sessions.add(saved)
  const rows = [{ sessionId: 's', at: 1, speaker: 'self' as const, text: '資料を送る', id: 1 }]
  await db.segments.add(rows[0]!)
  const sources = [{ id: 1, start: 0, quote: '資料' }]
  const text = '資料を送る'
  await db.minutes.add({
    id: 2,
    kind: 'todo',
    text,
    at: 20,
    sessionId: 's',
    answer: '',
    accepted: { revision: 1, sources },
    status: 'done',
  })
  await db.recaps.add({
    sessionId: 's',
    at: 20,
    generation: 'a',
    revision: 1,
    count: 1,
    template: { id: 'general', version: 1, name: '会話' },
    style: '標準',
    points: [{ kind: 'action', text, sources }],
  })
  await store.refreshSessions()
  env.nav.selectTab('sessions')
  await settle()
  await click($('[data-session]'))
  await vi.waitFor(() => expect($('[data-testid=saved-recap]').textContent).toContain('完了'))
  expect($('[data-testid=saved-recap]').textContent).not.toContain('議事録のやることに追加')
  expect(top().textContent).not.toContain('編集前')
  expect($('[data-testid=saved-recap]').textContent).toContain(
    '要約作成 ' + fmtDateTime((await db.minutes.toArray()).find((m) => m.accepted)!.at),
  )
  const minutes = await db.minutes.toArray()
  expect(sessionText({ ...saved, transcriptRevision: 2 }, rows, [], minutes)).not.toContain('キューは編集前')
  for (const transcriptRevision of [1, 2]) {
    const s = { ...saved, transcriptRevision }
    await db.sessions.put(s)
    const hit = (await lookup(db, '資料', new AbortController().signal)).hits.find((h) => h.kind === 'minute')
    for (const rendered of [
      hit?.label,
      sessionText(s, rows, [], minutes),
      JSON.stringify(sessionDocument(s, rows, [], minutes, false)),
    ])
      expect(rendered?.includes('編集前')).toBe(transcriptRevision === 2)
  }
  await db.recaps.update('s', { revision: 2, generation: 'b' })
  await vi.waitFor(() => expect($('[data-testid=saved-recap]').textContent).toContain('同じ内容の議事録（編集前）'))
})

import { editRecordEndpoint, putRecord } from '../src/config'
import { createLlmTransport } from '../src/llm/client'

it.each(['reservation', 'reserved', 'response', 'publish'])(
  'does not cross origins or publish after settings change at %s',
  async (phase) => {
    const { cfg, db, abort, count } = await setup()
    let settings = cfg.getSettings()
    const original = settings.llmProviders[0]!
    settings = putRecord(
      settings,
      'llm',
      editRecordEndpoint({ ...original, apiStyle: 'chat' }, 'https://api.openai.com/v1', 'test-origin-one'),
    )
    const change = () => {
      settings = putRecord(
        settings,
        'llm',
        editRecordEndpoint({ ...original, presetId: 'groq' }, 'https://api.groq.com/openai/v1', 'test-origin-two'),
      )
    }
    const seen: string[] = []
    const transport = createLlmTransport(() => settings, {
      fetch: async (url, init) => {
        seen.push(new URL(String(url)).origin + ' ' + new Headers(init?.headers).get('authorization'))
        if (phase === 'response') change()
        return Response.json({
          id: 'x',
          object: 'chat.completion',
          created: 0,
          model: 'm',
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: { role: 'assistant', content: seen.length === 1 ? response : support },
            },
          ],
        })
      },
    })
    if (phase === 'reservation') db.usage.hook('creating', change)
    if (phase === 'publish') db.recaps.hook('creating', change)
    const r = await generateRecap(
      { ...cfg, getSettings: () => settings, transport },
      { sessionId: 's', revision: 0, generation: undefined, settingsVersion: 0, style: '標準', templateId: 'general' },
      abort.signal,
      () => {
        if (phase === 'reserved') change()
      },
    )
    expect(r.ok).not.toBe(true)
    expect(seen).toEqual(
      Array(['reservation', 'reserved'].includes(phase) ? 0 : phase === 'publish' ? 2 : 1).fill(
        'https://api.openai.com Bearer test-origin-one',
      ),
    )
    expect(await count()).toBe(phase === 'reservation' ? 0 : phase === 'publish' ? 2 : 1)
    expect(await db.recaps.count()).toBe(0)
  },
)
it('saves new templates over unrelated setting changes without reverting those changes', async () => {
  const { db, env } = await harness()
  env.nav.push(<RecapPreferences />)
  await vi.waitFor(() => expect($('[data-testid=template-add]')).toBeTruthy())
  await click($('[data-testid=template-add]'))
  await input($('[data-testid=template-name]'), '作業報告')
  await input($('[data-testid=template-guidance]'), '課題')
  const defaults = [{ modeId: env.store.get().modes[0]!.id, templateId: 'general', style: '詳しく' as const }]
  await db.recapSettings.put({ id: 'preferences', version: 1, defaults, custom: [] })
  await settle()
  await click($('[data-testid=template-save]'))
  await vi.waitFor(async () => expect((await db.recapSettings.get('preferences'))?.custom[0]?.name).toBe('作業報告'))
  expect((await db.recapSettings.get('preferences'))?.defaults).toEqual(defaults)
})
it.each(cases.expected.unsupportedDespiteExactQuote)(
  'rejects an exact citation if the verification flags $claim',
  async ({ turn, claim, quote }) => {
    const { run, db, transport } = await setup()
    transport.replies.push(
      JSON.stringify({ points: [{ kind: 'decision', text: claim, sources: [{ turn, quote }] }] }),
      JSON.stringify({ verdicts: [{ point: 1, result: 'conflict' }] }),
    )
    expect((await run()).spent).toBe(2)
    expect(transport.calls[1]?.user).toContain(claim)
    expect(await db.recaps.count()).toBe(0)
  },
)
it('checks a late uncited correction even when the first window supported the claim', async () => {
  const { run, db, transport } = await setup(true)
  await db.segments.update(291, { text: '訂正、締切は金曜です' })
  transport.replies.push(
    response,
    result(201, '金曜'),
    response,
    support,
    JSON.stringify({ verdicts: [{ point: 1, result: 'conflict' }] }),
  )
  expect((await run()).spent).toBe(5)
  expect(transport.calls[4]?.user).toContain('訂正、締切は金曜です')
  expect(await db.recaps.count()).toBe(0)
})

import { takeDailyCall } from '../src/db'
import { newCustomMode } from '../src/modes'

it('uses stored IDs across duplicate names, renames and no-save, falling back on mode deletion', async () => {
  const { store, env, db } = await harness()
  const a = { ...newCustomMode('mode-a', 20), name: '字幕のみ' }
  const b = { ...newCustomMode('mode-b', 21), name: a.name }
  await store.saveMode(a)
  await store.saveMode(b)
  await db.recapSettings.put({
    id: 'preferences',
    version: 1,
    custom: [],
    defaults: [
      { modeId: a.id, templateId: 'planning', style: '詳しく' },
      { modeId: b.id, templateId: 'lecture', style: '簡潔' },
    ],
  })
  await db.sessions.add({ ...session('s'), modeId: a.id, endedAt: 2 })
  await db.segments.add({ sessionId: 's', at: 1, text: '内容', speaker: 'self' })
  await store.refreshSessions()
  env.nav.selectTab('sessions')
  await settle()
  await click($('[data-session]'))
  const value = () => $('[data-testid=recap-template]').getAttribute('value')
  await vi.waitFor(() => expect(value()).toBe('planning'))
  await store.saveMode({ ...a, name: '新しい名前', noSave: true })
  await settle()
  expect(value()).toBe('planning')
  await store.deleteMode(a.id)
  await vi.waitFor(() => expect(value()).toBe('general'))
})
it.each(['tab', 'background', 'back'])('aborts a pending job on %s and never resumes automatically', async (reason) => {
  const { store, env, db } = await harness()
  const generate = vi.fn<NonNullable<typeof env.controller.generateRecap>>(
    (_, signal) =>
      new Promise((resolve) => signal.addEventListener('abort', () => resolve({ message: '中止', spent: 1 }))),
  )
  env.controller.generateRecap = generate
  await db.sessions.add({ ...session('s'), endedAt: 2 })
  await db.segments.add({ sessionId: 's', at: 1, text: '内容', speaker: 'self' })
  await store.refreshSessions()
  env.nav.selectTab('sessions')
  await settle()
  await click($('[data-session]'))
  await vi.waitFor(() => expect($('[data-testid=recap-generate]')).toBeTruthy())
  await click($('[data-testid=recap-generate]'))
  if (reason === 'tab') {
    env.nav.selectTab('home')
    env.nav.selectTab('sessions')
  }
  if (reason === 'background') {
    window.dispatchEvent(new Event('pagehide'))
    window.dispatchEvent(new Event('pageshow'))
  }
  if (reason === 'back') env.nav.pop()
  await settle()
  expect(generate).toHaveBeenCalledOnce()
  expect(generate.mock.calls[0]?.[1].aborted).toBe(true)
})
it('charges the verification on the new day when generation crosses midnight', async () => {
  const { cfg, run, db, transport } = await setup()
  let now = 1000
  cfg.now = () => now
  transport.replies.push(response, support)
  expect(
    (
      await run(() => {
        now = 86401000
      })
    ).ok,
  ).toBe(true)
  expect((await usageOn(db, 1000)).llmCalls).toBe(1)
  expect((await usageOn(db, now)).llmCalls).toBe(1)
})
it('stops before verification if another job used the remaining daily slot', async () => {
  const { cfg, run, db, transport } = await setup()
  cfg.getSettings().caps.dailyCalls = 2
  vi.spyOn(transport, 'complete').mockImplementation(async () => {
    await takeDailyCall(db, cfg.now, () => 2)
    return response
  })
  expect((await run()).spent).toBe(1)
  expect(transport.complete).toHaveBeenCalledOnce()
  expect(await db.recaps.count()).toBe(0)
})
it('keeps the published recap when a later verification fails', async () => {
  const { run, db, transport, cfg, abort } = await setup(true)
  transport.replies.push(response, result(201, '次の話題'), response, support, unrelated)
  expect((await run()).ok).toBe(true)
  const prior = await db.recaps.get('s')
  expect(prior?.uncited).toEqual([{ from: 11193, to: 11193 }])
  const text = sessionText((await db.sessions.get('s'))!, await db.segments.toArray(), [], [], false, prior)
  expect(text).toContain(new Date(11193).toLocaleString('ja-JP') + '〜' + new Date(11193).toLocaleString('ja-JP'))
  transport.replies.push(
    response,
    result(201, '次の話題'),
    response,
    support,
    JSON.stringify({ verdicts: [{ point: 1, result: 'conflict' }] }),
  )
  const result2 = await generateRecap(
    cfg,
    {
      sessionId: 's',
      revision: 0,
      generation: prior?.generation,
      settingsVersion: 0,
      templateId: 'general',
      style: '標準',
    },
    abort.signal,
    () => {},
  )
  expect(result2.spent).toBe(5)
  expect(result2.ok).not.toBe(true)
  expect(await db.recaps.get('s')).toEqual(prior)
})
it('marks capture breaks for extraction, verification and handoff', async () => {
  const { db, run, transport } = await setup()
  await db.sessions.update('s', { gaps: [{ from: 5500, to: 7000 }], saveIncomplete: true })
  transport.replies.push(response, support)
  expect((await run()).ok).toBe(true)
  for (const c of transport.calls) {
    const input = JSON.parse(c.user)
    expect(input.incomplete).toBe(true)
    expect(input.speech[3].gapBefore).toBe(true)
    expect(c.system).toContain('gapBefore')
  }
  const recap = await db.recaps.get('s')
  const s = await db.sessions.get('s')
  const segments = await db.segments.toArray()
  expect(sessionDocument(s!, segments, [], [], false, recap).sections[0]?.lines.join('')).toContain('録音の中断')
  expect(sessionText(s!, segments, [], [], false, recap)).toContain('録音の中断')
})
it('reports remembered effort omission and the cost of retrying', async () => {
  const { run, transport } = await setup()
  vi.spyOn(transport, 'complete').mockImplementation(async (call) => {
    call.onHistoryEffortRejected?.()
    throw new Error('failure')
  })
  const result = await run()
  expect(result.message).toContain('再起動')
  expect(result.message).toContain('利用回数')
  expect(transport.complete).toHaveBeenCalledOnce()
})
it.each(['unrelated', 'uncited', 'duplicate', 'missing', 'out-of-range'])(
  'rejects incomplete verification: %s',
  async (mode) => {
    const { run, db, transport } = await setup(true)
    const item = JSON.parse(response).points[0]
    const combined = JSON.stringify({ points: [item, { ...item, text: '木曜の午後' }] })
    const verdict = (point: number) => ({ point, result: 'supported' })
    const first =
      mode === 'duplicate' ? [verdict(1), verdict(1)] : mode === 'missing' ? [verdict(1)] : [verdict(1), verdict(3)]
    if (mode === 'unrelated' || mode === 'uncited')
      transport.replies.push(
        response,
        result(201, '次の話題'),
        response,
        unrelated,
        mode === 'uncited' ? support : unrelated,
      )
    else
      transport.replies.push(
        response,
        result(201, '次の話題'),
        combined,
        JSON.stringify({ verdicts: first }),
        JSON.stringify({ verdicts: [verdict(1), verdict(2)] }),
      )
    expect((await run()).spent).toBe(mode === 'unrelated' || mode === 'uncited' ? 5 : 4)
    expect(await db.recaps.count()).toBe(0)
  },
)

import { fmtDateTime } from '../src/ui/format'
import { byText } from './helpers/ui'

it('preserves a concurrent edit as a copy without overwriting the latest template', async () => {
  const { db, env } = await harness()
  const base = { id: 'x', version: 1, category: '自作', name: '講演会', guidance: '導入' }
  await db.recapSettings.put({ id: 'preferences', version: 1, custom: [base], defaults: [] })
  env.nav.push(<RecapPreferences />)
  await vi.waitFor(() => expect(byText('編集', 'ion-button')).toBeTruthy())
  await click(byText('編集', 'ion-button'))
  await input($('[data-testid=template-guidance]'), '私の下書き')
  await db.recapSettings.update('preferences', { version: 2, custom: [{ ...base, version: 2, guidance: '最新版' }] })
  await vi.waitFor(() => expect(byText('別名で保存する準備')).toBeTruthy())
  await click(byText('別名で保存する準備'))
  await input($('[data-testid=template-name]'), '講演会の控え')
  await click($('[data-testid=template-save]'))
  await vi.waitFor(async () =>
    expect((await db.recapSettings.get('preferences'))?.custom.map((t) => t.guidance)).toEqual([
      '最新版',
      '私の下書き',
    ]),
  )
})
it.each(['conflict', 'unrelated', 'malformed'])('distinguishes evidence failure %s', async (verdict) => {
  const { transport, run } = await setup()
  transport.replies.push(
    response,
    verdict === 'malformed' ? '{' : JSON.stringify({ verdicts: [{ point: 1, result: verdict }] }),
  )
  expect((await run()).message).toContain(
    verdict === 'conflict' ? '食い違い' : verdict === 'unrelated' ? '根拠が不足' : '確認結果を読み取れません',
  )
})
it('uses displayed speaker numbers in recap creation and verification without names', async () => {
  const { db, transport, run } = await setup()
  const participants = ['非公開甲', '非公開乙'].map((name) => ({ id: crypto.randomUUID(), name }))
  await db.sessions.update('s', { participants })
  await db.segments.update(41, { participantId: participants[1]!.id })
  transport.replies.push(response, support)
  expect(await run()).toMatchObject({ ok: true })
  for (const call of transport.calls) {
    expect(call.system).toContain('P番号は画面の話者番号')
    expect(JSON.parse(call.user).speech[0].speaker).toBe('P2')
    expect(call.user).not.toContain('非公開')
  }
})

it('binds automatic requests to the configured summary account across changes and restart', async () => {
  const { store, kv, db } = await harness()
  const { AppStore } = await import('../src/ui/store')
  const legacy = store.summaryDestination()!
  expect(await store.verifyDestination(legacy)).toBe(true)
  expect(await (await AppStore.open(kv, db)).verifyDestination(legacy)).toBe(false)
  await store.update((s) => ({ ...s, debugLog: true }))
  expect(await (await AppStore.open(kv, db)).verifyDestination(legacy)).toBe(true)
  await store.update((s) => ({
    ...s,
    llmProviders: s.llmProviders.map((r) => ({ ...r, endpoint: { ...r.endpoint, apiKey: 'sk-test-replaced' } })),
  }))
  expect(await store.verifyDestination(legacy)).toBe(false)
  const changed = store.summaryDestination()!
  expect(await store.verifyDestination(changed)).toBe(true)
  await store.saveConversationAI('showMinutes', false)
  expect(store.summaryDestination()).toBeUndefined()
  await store.saveConversationAI('showMinutes', true)
  expect(await store.verifyDestination(changed)).toBe(false)
  await store.update((s) => ({ ...s, privateMode: true }))
  expect(store.summaryDestination()).toBeUndefined()
})

async function folderFixture() {
  const h = await setup()
  const { db, cfg, abort, transport } = h
  const folderId = 'fixture-folder'
  await db.folders.add({ id: folderId, name: '非公開フォルダ', key: '非公開フォルダ' })
  await db.sessions.update('s', { folderId, startedAt: 100 })
  await db.sessions.add({ ...session('other-session'), folderId, startedAt: 30000, endedAt: 40000 })
  await db.segments.add({
    sessionId: 'other-session',
    id: 101,
    at: 31000,
    speaker: 'other',
    text: '古い予定',
    editedText: '変更は金曜です',
  })
  await db.sessions.add({ ...session('outside'), endedAt: 40000 })
  await db.segments.add({ sessionId: 'outside', at: 31000, speaker: 'other', text: '対象外の発言' })
  const request = {
    folderId,
    settingsVersion: 0,
    generation: undefined,
    revision: undefined,
    members: [
      { id: 's', revision: 0 },
      { id: 'other-session', revision: 0 },
    ],
  }
  const update = () => generateRecap(cfg, request, abort.signal, () => {})
  const latest = JSON.stringify({
    points: [{ kind: 'decision', text: '変更は金曜です', sources: [{ turn: 8, quote: '変更は金曜です' }] }],
  })
  transport.replies.push(response, latest, latest, unrelated, support)
  return { ...h, request, update }
}
it('§75 synthesizes only the selected folder, using global citations and one daily reservation per call', async () => {
  const { request, update, db, transport, count, cfg } = await folderFixture()
  cfg.getSettings().caps.dailyCalls = 4
  expect((await update()).spent).toBe(0)
  expect(transport.calls).toHaveLength(0)
  cfg.getSettings().caps.dailyCalls = 5
  expect(await update()).toMatchObject({ ok: true, spent: 5 })
  expect(await count()).toBe(5)
  expect(await db.recaps.count()).toBe(0)
  const saved = await db.table('overviews').get(request.folderId)
  expect(saved.uncited).toEqual([{ sessionId: 's', from: cases.short[0]!.at, to: cases.short[6]!.at }])
  expect(saved.points[0].sources).toEqual([{ id: 101, start: 0, quote: '変更は金曜です' }])
  const data = transport.calls.map((c) => c.user).join(' ')
  for (const text of [
    '古い予定',
    '対象外の発言',
    '非公開フォルダ',
    'other-session',
    'private-title',
    ...cases.expected.neverInPrompt,
  ])
    expect(data).not.toContain(text)
  expect(JSON.parse(transport.calls[1]!.user).speech[0].turn).toBe(8)
})
it.each(['delete', 'edit', 'cancel'])('§75 stops a multi-session update after %s', async (why) => {
  const { update, db, transport, abort } = await folderFixture()
  vi.spyOn(transport, 'complete').mockImplementationOnce(async () => {
    if (why === 'cancel') abort.abort()
    if (why === 'delete') await deleteSession(db, 'other-session')
    if (why === 'edit')
      await saveTranscript(db, 'other-session', 0, [], [{ id: 101, editedText: '再変更' }], () => true)
    return response
  })
  expect((await update()).spent).toBe(1)
  expect(transport.complete).toHaveBeenCalledOnce()
  expect(await db.table('overviews').count()).toBe(0)
})

it('§75 preserves the published result on failure and rejects obsolete updates before charging', async () => {
  const { request, update, db, transport, cfg, abort, count } = await folderFixture()
  expect((await update()).ok).toBe(true)
  const prior = await db.overviews.get(request.folderId)
  expect((await update()).spent).toBe(0)
  expect(await count()).toBe(5)
  transport.replies.push('invalid')
  const refresh = { ...request, generation: prior!.generation }
  expect((await generateRecap(cfg, refresh, abort.signal, () => {})).spent).toBe(1)
  expect(await db.overviews.get(request.folderId)).toEqual(prior)
})
it('§75 rejects credentials even in a later source before sending anything', async () => {
  const { db, update, cfg, transport } = await folderFixture()
  await db.segments.update(101, { editedText: cfg.getSettings().llmProviders[0]!.endpoint.apiKey })
  expect((await update()).spent).toBe(0)
  expect(transport.calls).toHaveLength(0)
})

it('§75 preserves the old overview and reports a publication failure after verification', async () => {
  const { db, request, update } = await folderFixture()
  const prior = { folderId: request.folderId, generation: 'prior', at: 1, points: [], uncited: [] }
  await db.overviews.add(prior)
  vi.spyOn(db.overviews, 'put').mockRejectedValueOnce(new Error('quota'))
  Object.assign(request, { generation: prior.generation })
  expect(await update()).toMatchObject({ spent: 5, message: expect.stringContaining('保存できません') })
  expect(await db.overviews.get(request.folderId)).toEqual(prior)
})
it('§75 rejects oversized speech without charging', async () => {
  const { db, update } = await folderFixture()
  await db.segments.update(101, { editedText: '文'.repeat(6001) })
  expect(await update()).toMatchObject({ spent: 0, message: expect.stringContaining('発言を訂正') })
})
it('§75 refuses to overwrite a newer publication after the final verification', async () => {
  const { db, request, update } = await folderFixture()
  const winner = { folderId: request.folderId, generation: 'winner', at: 2, points: [], uncited: [] }
  const transact = db.transaction.bind(db)
  const spy = vi.spyOn(db, 'transaction')
  spy.mockImplementation(((...args: Parameters<typeof transact>) => {
    if (args[0] === 'rw' && Array.isArray(args[1]) && args[1].includes(db.segments)) {
      spy.mockRestore()
      return db.overviews.put(winner).then(() => transact(...args))
    }
    return transact(...args)
  }) as typeof transact)
  expect(await update()).toMatchObject({ spent: 5, ok: false })
  expect(await db.overviews.get(request.folderId)).toEqual(winner)
})

it.each(['ok', 'midnight', 'delete', 'new', 'edit', 'cap'] as const)(
  '§76 weekly evidence and budget (%s)',
  async (scenario) => {
    const { db, cfg, transport, abort } = await setup()
    let time = new Date(2027, 0, 1, 23, 59).getTime()
    cfg.now = () => time
    const start = new Date(2026, 11, 26).getTime()
    await db.sessions.update('s', { startedAt: start, endedAt: start + 20000 })
    for (const [id, at] of [
      ['prior', start - 1],
      ['tomorrow', new Date(2027, 0, 2).getTime()],
    ] as const) {
      await db.sessions.add({ ...session(id), startedAt: at, endedAt: at + 30000 })
      await db.segments.add({ sessionId: id, at, speaker: 'self', text: '期間外の発言' })
    }
    await db.tasks.add({
      id: 'private',
      title: '非公開の用件',
      category: '家庭',
      urgent: false,
      status: 'open',
      revision: 0,
      createdAt: time,
      due: null,
    })
    const request = { day: storage.localDay(time), settingsVersion: 0, members: [{ id: 's', revision: 0 }] }
    if (scenario === 'ok') {
      await db.sessions.add({ ...session('silent'), startedAt: time - 10, endedAt: time })
      request.members.push({ id: 'silent', revision: 0 })
    }
    if (scenario === 'cap') cfg.getSettings().caps.dailyCalls = 1
    const complete = vi.spyOn(transport, 'complete').mockImplementationOnce(async () => {
      if (scenario === 'delete') await deleteSession(db, 's')
      if (scenario === 'midnight') time += 60000
      if (scenario === 'edit') await saveTranscript(db, 's', 0, [], [{ id: 97, editedText: '再変更' }], () => true)
      if (scenario === 'new') await db.sessions.add({ ...session('new'), startedAt: time - 100, endedAt: time })
      return response
    })
    transport.replies.push(support)
    const result = await generateRecap(cfg, request, abort.signal, () => {})
    if (scenario === 'cap') expect(result.message).toContain('今日の残り回数')
    expect(result.spent).toBe(scenario === 'ok' ? 2 : scenario === 'cap' ? 0 : 1)
    expect(complete).toHaveBeenCalledTimes(result.spent)
    for (const [input] of complete.mock.calls) {
      expect(input.user).not.toMatch(/期間外の発言|非公開の用件|private-title/)
    }
    if (scenario === 'ok') expect(result.weekly?.points[0]?.sources[0]?.id).toBe(97)
    else expect(result.weekly).toBeUndefined()
    expect(await db.overviews.count()).toBe(0)
    expect(await db.recaps.count()).toBe(0)
  },
)
it('§76 keeps calendar boundaries independent across a skipped midnight', async () => {
  const { weekDates } = await import('../src/folder-overview')
  const original = process.env.TZ
  try {
    process.env.TZ = 'America/Santiago'
    expect(weekDates('2026-09-06')).toEqual({
      start: new Date(2026, 7, 31).getTime(),
      end: new Date(2026, 8, 7).getTime(),
    })
  } finally {
    if (original === undefined) delete process.env.TZ
    else process.env.TZ = original
  }
})
it('§76 never spends tomorrow’s allowance when midnight falls just after the source check', async () => {
  const { db, cfg, transport, abort } = await setup()
  const { default: Dexie } = await import('dexie')
  const module = await import('../src/folder-overview')
  const original = module.overviewCurrent
  let time = new Date(2027, 0, 1, 23, 59, 59, 999).getTime()
  const day = storage.localDay(time)
  cfg.now = () => time
  await db.sessions.update('s', { startedAt: time - 20000, endedAt: time })
  const spy = vi.spyOn(module, 'overviewCurrent').mockImplementation((...args) =>
    original(...args).then((valid) => {
      if (Dexie.currentTransaction?.mode === 'readwrite') time++
      return valid
    }),
  )
  try {
    const result = await generateRecap(
      cfg,
      { day, members: [{ id: 's', revision: 0 }], settingsVersion: 0 },
      abort.signal,
      () => {},
    )
    expect(storage.localDay(time)).not.toBe(day)
    expect((await usageOn(db, time)).llmCalls).toBe(0)
    expect(result.spent).toBe(0)
    expect(transport.calls).toHaveLength(0)
  } finally {
    spy.mockRestore()
  }
})

it('rejects a credential in saved speech before reservation', async () => {
  const { db, transport, run } = await setup()
  await db.segments.add({ sessionId: 's', at: 23, speaker: 'other', text: '合成案件 ' + FAKE_STT_KEY })
  const result = await run()
  expect(result.message).toContain('キー')
  expect(transport.calls).toHaveLength(0)
  expect(await db.usage.count()).toBe(0)
})

it.each([
  'key',
  'default',
  'private',
  'minutes',
  'revoke',
  'keep',
  'other',
  'grantFailure',
  'revokeFailure',
  'notice',
] as const)('§134 memory consent %s', async (mode) => {
  const { store, kv, db } = await harness()
  const { AGENT_ORIGINS } = await import('../src/providers')
  const { withoutKeys } = await import('../src/config')
  const { AppStore } = await import('../src/ui/store')
  const site = 'https://assistant.invalid'
  const before = AGENT_ORIGINS.hermes
  vi.stubGlobal('origin', 'https://app.invalid')
  AGENT_ORIGINS.hermes = new Set([site])
  try {
    const row = {
      id: crypto.randomUUID(),
      kind: 'hermes' as const,
      label: '接続先',
      model: '',
      endpoint: { baseUrl: site + '/v1', keyOrigin: site, apiKey: 'test-memory-key' },
    }
    await store.update((s) => ({ ...s, agents: [row], defaultAgentId: row.id }))
    expect(store.memoryDestination()).toBeUndefined()
    if (mode === 'grantFailure') {
      const save = kv.set.bind(kv)
      vi.spyOn(kv, 'set').mockImplementationOnce(async (k, v) => {
        await save(k, v)
        return false
      })
      await expect(store.grantMemory(store.get().settings)).rejects.toThrow()
      expect((await AppStore.open(kv, db)).memoryDestination()).toBeUndefined()
      expect(await db.memoryGrants.count()).toBe(0)
      return
    }
    await store.grantMemory(store.get().settings)
    const grant = store.get().settings.memoryConsent!
    expect(store.memoryDestination()).toBe(grant)
    expect(await store.verifyMemory(grant)).toBe(true)
    expect(withoutKeys(store.get().settings).memoryConsent).toBeUndefined()
    if (mode === 'revokeFailure') {
      vi.spyOn(kv, 'set').mockResolvedValueOnce(false)
      await expect(store.update((s) => ({ ...s, memoryConsent: undefined }))).rejects.toThrow()
      expect(await store.verifyMemory(grant)).toBe(false)
      expect((await AppStore.open(kv, db)).memoryDestination()).toBeUndefined()
      return
    }
    if (mode === 'notice') {
      const notices: (string | undefined)[] = []
      const stop = store.subscribe(() => notices.push(store.memoryDestination()))
      await store.update((s) => ({ ...s, llmProviders: s.llmProviders.map((r) => ({ ...r, model: 'changed-model' })) }))
      stop()
      expect(notices.at(-1)).toBe(grant)
      return
    }
    const target = mode === 'other' ? await AppStore.open(kv, db) : store
    if (mode === 'key')
      await target.update((s) => ({ ...s, agents: [{ ...row, endpoint: { ...row.endpoint, apiKey: 'changed' } }] }))
    if (mode === 'default') await target.update((s) => ({ ...s, defaultAgentId: null }))
    if (mode === 'private') await target.update((s) => ({ ...s, privateMode: true }))
    if (mode === 'minutes') await target.saveConversationAI('showMinutes', false)
    if (mode === 'revoke' || mode === 'other') await target.update((s) => ({ ...s, memoryConsent: undefined }))
    if (mode === 'other') await store.update((s) => ({ ...s, debugLog: true }))
    if (mode === 'keep') await target.update((s) => ({ ...s, debugLog: true }))
    expect(await store.verifyMemory(grant)).toBe(mode === 'keep')
    expect(target.get().settings.memoryConsent).toBe(mode === 'keep' ? grant : undefined)
  } finally {
    AGENT_ORIGINS.hermes = before
    vi.unstubAllGlobals()
  }
})

it.each(['success', 'edit-during-verification'])('speaker recap %s', async (why) => {
  const settings = configured()
  settings.llmProviders[0]!.label = 'Basic'
  const { db, store, env } = await harness(settings)
  const transport = new StubTransport()
  const cfg = { db, getSettings: () => store.get().settings, now: () => 1000, transport, savingAI: undefined }
  await db.sessions.add({ ...session('s'), endedAt: 20000 })
  await db.segments.bulkAdd(
    cases.short.map((row) => ({ ...row, speaker: row.speaker as 'self' | 'other' | 'unknown', sessionId: 's' })),
  )
  const participants = ['仮名甲', '仮名乙'].map((name) => ({ id: crypto.randomUUID(), name }))
  const apply = (revision: number, index: number) =>
    saveTranscript(db, 's', revision, participants, [{ id: 97, participantId: participants[index]!.id }], () => true)
  expect(await apply(0, 1)).toBe('saved')
  expect((await usageOn(db, 1000)).llmCalls).toBe(0)
  expect((await db.sessions.get('s'))?.speakerRecapPending).toBe(true)
  await store.refreshSessions()
  env.controller.generateRecap = (request, signal, progress) => generateRecap(cfg, request, signal, progress)
  env.nav.selectTab('sessions')
  await vi.waitFor(() => expect($('[data-session]')).toBeTruthy())
  await click($('[data-session]'))
  await vi.waitFor(() => expect($('[data-testid=speaker-recap]')).toBeTruthy())
  expect(transport.calls).toHaveLength(0)
  const panel = () => $('[data-testid=saved-recap]').textContent
  expect(panel()).toContain('api.openai.com')
  expect(panel()).toContain('最大2回')
  let release!: (value: string) => void
  const hold = new Promise<string>((resolve) => {
    release = resolve
  })
  transport.replies.push(response, hold)
  await click($('[data-testid=recap-generate]'))
  await vi.waitFor(() => expect(transport.calls.length).toBe(2))
  for (const call of transport.calls) {
    expect(call.user).not.toContain('仮名')
    expect(JSON.parse(call.user).speech.at(-1).speaker).toBe('P2')
  }
  if (why !== 'success') expect(await apply(1, 0)).toBe('saved')
  release(support)
  await vi.waitFor(() => expect(panel()).toContain('今回の利用回数 2回'))
  if (why === 'success') {
    await vi.waitFor(() => expect(panel()).toContain('話者2・仮名乙'))
    expect((await db.sessions.get('s'))?.speakerRecapPending).toBeUndefined()
  } else expect((await db.sessions.get('s'))?.speakerRecapPending).toBe(true)
  expect(await db.recaps.count()).toBe(why === 'success' ? 1 : 0)
  expect((await db.sessions.get('s'))?.transcriptRevision).toBe(why === 'success' ? 1 : 2)
})

it('detects accidental key in the summary model display without logging content', async () => {
  const settings = (await import('./helpers/ui')).configured()
  settings.llmUse.summary.model = FAKE_STT_KEY
  const { env, store, db } = await harness(settings)
  env.controller.generateRecap = async () => ({ spent: 0, message: '' })
  await db.sessions.add({ ...session('s'), endedAt: 20000 })
  await db.segments.add({ at: 1, text: '仮', sessionId: 's', speaker: 'other' })
  await store.refreshSessions()
  env.nav.selectTab('sessions')
  await vi.waitFor(() => expect($('[data-session]')).toBeTruthy())
  await click($('[data-session]'))
  await vi.waitFor(() => expect($('[data-testid=recap-generate]')).toBeTruthy())
  expect($('[data-testid=recap-generate]').hasAttribute('disabled')).toBe(true)
  expect($('[data-testid=saved-recap]').textContent?.includes(FAKE_STT_KEY)).toBe(false)
})

it('§145 rolls back the obsolete recap deletion and retains pending speaker edits across reopen', async () => {
  const { db, run, transport } = await setup()
  transport.replies.push(response, support)
  expect((await run()).ok).toBe(true)
  const old = await db.recaps.get('s')
  const person = { id: crypto.randomUUID(), name: '仮名' }
  const edit = (active: () => boolean) =>
    saveTranscript(db, 's', 0, [person], [{ id: 97, participantId: person.id }], active)
  await expect(edit(vi.fn().mockReturnValueOnce(true).mockReturnValue(false))).rejects.toBeInstanceOf(
    storage.TranscriptExpired,
  )
  expect(await db.recaps.get('s')).toEqual(old)
  expect((await db.sessions.get('s'))?.speakerRecapPending).toBeUndefined()
  expect(await edit(() => true)).toBe('saved')
  expect(await saveTranscript(db, 's', 1, [person], [{ id: 41, editedText: '別の発言' }], () => true)).toBe('saved')
  const reopened = new storage.AppDB(db.name)
  try {
    expect(await reopened.recaps.get('s')).toBeUndefined()
    expect(await reopened.sessions.get('s')).toMatchObject({ speakerRecapPending: true, transcriptRevision: 2 })
    expect(transport.calls.length).toBe(2)
  } finally {
    reopened.close()
  }
})
