// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { deleteSession, saveTranscript, usageOn } from '../src/db'
import { generateRecap } from '../src/recap-job'
import { StubTransport, session } from './helpers/lifecycle'
import { harness } from './helpers/ui'
import cases from './recap-cases.json'

const result = (turn: number, quote: string) =>
  JSON.stringify({ points: [{ kind: 'decision', text: '提出は木曜14時', sources: [{ turn, quote }] }] })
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
  transport.replies.push(response)
  expect(await run()).toMatchObject({ ok: true, spent: 1 })
  expect(transport.calls[0]).toMatchObject({ kind: 'summary', use: 'summary', singleAttempt: 'recap', maxTokens: 4096 })
  for (const text of ['private-title', ...cases.expected.neverInPrompt])
    expect(transport.calls[0]?.user).not.toContain(text)
  expect((await db.recaps.get('s'))?.points[0]?.sources).toEqual([{ id: 97, start: 0, quote: '木曜の14時' }])
  expect(await count()).toBe(1)
  await transport.calls[0]?.receipt?.settle?.(0.01)
  expect((await usageOn(db, 1000)).costUsd).toBe(0.01)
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
  cfg.getSettings().caps.dailyCalls = 3
  transport.replies.push(response, result(201, '次の話題'), response)
  expect(await run()).toMatchObject({ spent: 3, ok: true })
  expect(await count()).toBe(3)
  expect(new Set(transport.calls.map((c) => c.receipt)).size).toBe(3)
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
  transport.replies.push(response)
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
