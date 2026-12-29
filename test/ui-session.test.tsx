import { AGENT_ORIGINS } from '../src/providers'
// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { describe, expect, it, vi } from 'vitest'
import { agentEdit } from '../src/agent'
import { loadSettings } from '../src/config'
import * as storage from '../src/db'
import {
  appendMinutesIfSaved,
  appendSegments,
  createSession,
  finalizeSession,
  listSessions,
  type SegmentRow,
  type SessionRow,
} from '../src/db'
import { composeStatus } from '../src/glasses/text'
import { classifyMode, suggestedMode, suggestedPreset } from '../src/mode-suggestion'
import { CAPTIONS_ONLY_ID, newCustomMode } from '../src/modes'
import { STATUS_TEXT } from '../src/status'
import * as tasks from '../src/tasks'
import {
  fmtClock,
  fmtCost,
  fmtTime,
  PARAGRAPH_CHARS,
  sessionDocument,
  sessionText,
  toTurns,
  transcriptItems,
} from '../src/ui/format'
import { startFromPhone } from '../src/ui/home'
import { EXPORT_ERROR } from '../src/ui/sessions'
import { ExpiredScreen } from '../src/ui/store'
import { $, byText, click, configured, disabled, harness, input, ion, settle, top } from './helpers/ui'

describe('format', () => {
  const seg = (at: number, speaker: SegmentRow['speaker'], text: string) => ({ at, speaker, text })
  it('one turn per speaker change; unknown counts as other; long turns split into paragraphs (I-152)', () => {
    const long = 'あ'.repeat(PARAGRAPH_CHARS)
    const turns = toTurns([
      seg(0, 'other', 'こんにちは。'),
      seg(1, 'unknown', '元気ですか？'),
      seg(2, 'self', '元気です。'),
      seg(3, 'other', long),
      seg(4, 'other', '次の段落。'),
      seg(40_000, 'other', '間が空いた。'),
      seg(40_001, 'other', '  '),
    ])
    expect(turns.map((t) => t.speaker)).toEqual(['other', 'self', 'other'])
    expect(turns[0]?.paragraphs).toEqual(['こんにちは。元気ですか？'])
    expect(turns[2]?.paragraphs).toEqual([long, '次の段落。', '間が空いた。'])
    expect(toTurns([seg(0, 'other', 'hello'), seg(1, 'other', 'world')])[0]?.paragraphs).toEqual(['hello world'])
  })
  it('preserves edited tab speech in separate history and export turns', () => {
    const participants = [{ id: 'one', name: '司会' }]
    const base = { ...seg(0, 'other', '会場'), sessionId: 's', participantId: 'one' }
    const rows = [
      base,
      { ...base, at: 1, source: 'tab' as const, text: '仮', editedText: '遠隔' },
      { ...base, at: 2, text: '再開' },
    ]
    const turns = transcriptItems(rows, [], participants)
    expect(turns).toMatchObject([{ label: '話者1・司会' }, { label: 'タブ・話者1・司会' }, { label: '話者1・司会' }])
    const text = sessionText(
      {
        modeName: '会話',
        startedAt: 0,
        endedAt: 40000,
        costUsd: null,
        gaps: [],
        participants,
      } as unknown as SessionRow,
      rows,
      [],
    )
    expect(text).toContain('タブ・話者1・司会')
    expect(text).toContain('遠隔')
    expect(text).not.toContain('仮')
  })
  it('groups nearby unknowns visually without merging speech, crossing gaps or hiding assignments', () => {
    const rows = [0, 2000, 3000, 3500, 33500, 34000].map((at, i) => ({
      ...seg(at, 'unknown', '発言' + i),
      sessionId: 's',
    }))
    const gaps = [{ from: 2400, to: 2600 }]
    const items = transcriptItems(rows, gaps)
    expect(items.map((t) => t.kind)).toEqual(['turn', 'gap', 'turn', 'turn'])
    expect(items[0]).toMatchObject({
      label: '話者不明（同一人物とは限りません）',
      paragraphs: [fmtTime(0) + '　発言0', fmtTime(2000) + '　発言1'],
    })
    const text = sessionText(
      { modeName: '会話', startedAt: 0, endedAt: 40000, costUsd: null, gaps } as unknown as SessionRow,
      rows,
      [],
    )
    expect(text.match(/話者不明/g)).toHaveLength(3)
    expect(text).not.toContain('発言0発言1')
    const three = rows.slice(0, 3)
    expect(transcriptItems(three, [])).toHaveLength(1)
    const assigned = three.map((r, i) => (i === 1 ? { ...r, participantId: 'one' } : r))
    expect(transcriptItems(assigned, [], [{ id: 'one', name: '司会' }])).toHaveLength(3)
    expect(transcriptItems([seg(0, 'unknown', '発言'), seg(1, 'other', '返答')], [])).toHaveLength(2)
  })
  it('saved transcript: a recording gap between segments cuts the turn and shows as its own item (SPEC §10)', () => {
    const items = transcriptItems(
      [seg(0, 'other', 'はじめ。'), seg(5_000, 'other', 'つづき。'), seg(9_000, 'self', 'はい。')],
      [
        { from: 1_000, to: 4_000 },
        { from: 10_000, to: 12_000 }, // after the last segment: nothing to separate
      ],
    )
    expect(items.map((i) => i.kind)).toEqual(['turn', 'gap', 'turn', 'turn'])
    expect(items[1]).toMatchObject({ kind: 'gap', from: 1_000, to: 4_000 })
    expect(items[2]).toMatchObject({ kind: 'turn', speaker: 'other', paragraphs: ['つづき。'] })
    // A gap before the first kept segment separates nothing either.
    expect(transcriptItems([seg(5_000, 'self', 'x')], [{ from: 0, to: 1_000 }]).map((i) => i.kind)).toEqual(['turn'])
    const s = { modeName: '会話', startedAt: 0, endedAt: 60_000, costUsd: 0, gaps: [{ from: 1_000, to: 4_000 }] }
    const txt = sessionText(
      s as unknown as SessionRow,
      [
        { sessionId: 'x', at: 0, speaker: 'other', text: 'はじめ。' },
        { sessionId: 'x', at: 5_000, speaker: 'other', text: 'つづき。' },
      ],
      [],
    )
    expect(txt).toContain('録音が途切れました')
    expect(txt.indexOf('はじめ。')).toBeLessThan(txt.indexOf('録音が途切れました'))
    expect(txt.indexOf('録音が途切れました')).toBeLessThan(txt.indexOf('つづき。'))
    expect(txt).not.toContain('はじめ。つづき。')
  })
  it('cost, clock and export text', () => {
    expect(fmtCost(undefined as unknown as number)).toBe('確認できません')
    expect(fmtCost('unavailable' as unknown as number)).toBe('確認できません')
    expect(fmtCost(Number.NaN)).toBe('確認できません')
    expect(fmtCost(-1)).toBe('確認できません')
    expect(fmtCost(0)).toBe('$0')
    expect(fmtCost(0.004)).toBe('$0.01未満')
    expect(fmtCost(1.234)).toBe('$1.23')
    expect(fmtClock(65_000)).toBe('1:05')
    expect(fmtClock(3_725_000)).toBe('1:02:05')
    const s = { modeName: '会話', startedAt: 0, endedAt: 600_000, costUsd: 0.02, gaps: [] } as unknown as SessionRow
    const txt = sessionText(
      s,
      [{ sessionId: 'x', at: 0, speaker: 'self', text: 'はい' }],
      [{ sessionId: 'x', at: 1, kind: 'cue', label: '回答', text: '答え', trigger: '質問？', quiet: false }],
      [],
      true,
    )
    expect(txt).toContain('自分（')
    expect(txt).toContain('重要な内容は確認してください。')
    expect(txt).toContain('［回答］答え')
    expect(txt).toContain('← 質問？')
    expect(txt).toContain('AI費用: $0.02')
    const off = { ...s, state: { ...s.state, ai: { showSupport: false, showMinutes: false } } }
    expect(sessionText(off, [], [])).not.toMatch(/■ (キュー|議事録)/)
  })
})

describe('ホーム and Start sheet', () => {
  it('§134 shows automatic sharing before recording only saved sessions', async () => {
    const h = await harness(configured({ activeModeId: 'conversation' }))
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
      await h.store.update((s) => ({ ...s, agents: [row], defaultAgentId: row.id }))
      await h.store.grantMemory(h.store.get().settings)
      await settle()
      expect(top().textContent).toContain('要約を接続1に自動送信')
      await click($('[data-testid="home-start"]'))
      expect(top().textContent).toContain('要約を接続1に自動送信')
      await ion($('[data-testid="start-modes"]'), 'ionChange', { value: 'captions-only' })
      expect(top().textContent).not.toContain('要約を接続1に自動送信')
    } finally {
      AGENT_ORIGINS.hermes = before
      vi.unstubAllGlobals()
    }
  })
  it('limits the search notice to modes offering the default answer action', async () => {
    const settings = configured({ activeModeId: 'conversation' })
    const { applyEndpointEdit } = await import('../src/config')
    const { TAVILY } = await import('../src/providers')
    settings.search = {
      ...settings.search,
      enabled: true,
      tavily: applyEndpointEdit(settings.search.tavily, TAVILY, 'fixture-only'),
    }
    settings.search.portraits = true
    const h = await harness(settings)
    await h.store.saveMode({ ...h.store.get().modes.find((m) => m.id === 'conversation')!, namedLookup: true })
    await settle()
    expect(top().textContent).toContain('Wikimedia')
    await click($('[data-testid="home-start"]'))
    expect(top().textContent).toContain('Wikimedia')
    expect(top().textContent).toContain('ウェブ検索')
    await ion($('[data-testid="start-modes"]'), 'ionChange', { value: 'captions-only' })
    expect(top().textContent).not.toContain('ウェブ検索')
  })
  it('locks the start sheet choices while starting and unlocks them after a page failure', async () => {
    const h = await harness(configured({ mic: 'phone' }))
    let fail!: () => void
    const pending = new Promise<void>((_, reject) => {
      fail = () => reject(new Error('グラスの接続を確認してください'))
    })
    vi.spyOn(h.controller, 'startSession').mockReturnValueOnce(pending)
    await click($('[data-testid="home-start"]'))
    const go = $('[data-testid="start-go"]')
    const mic = $('[data-testid="mic-segment"]')
    const mode = $('[data-mode="lecture"]')
    await click(go)
    try {
      expect(disabled(go)).toBe(true)
      expect(disabled(mic)).toBe(true)
      expect(disabled(mode)).toBe(true)
    } finally {
      fail()
      await settle()
    }
    expect(disabled(go)).toBe(false)
    expect(disabled(mic)).toBe(false)
    expect(disabled(mode)).toBe(false)
    await ion(mic, 'ionChange', { value: 'glasses' })
    await click(go)
    expect(h.controller.calls.find((call) => call.name === 'startSession')?.args[0]).toMatchObject({ mic: 'glasses' })
  })

  it('phone start cancelled by exit while saving the microphone never starts a session', async () => {
    const h = await harness(configured({ mic: 'glasses' }))
    const lifetime = new AbortController()
    Object.defineProperty(h.controller, 'startSignal', { get: () => lifetime.signal })
    const save = h.env.store.saveMic
    vi.spyOn(h.env.store, 'saveMic').mockImplementationOnce(async (...args) => {
      await save(...args)
      lifetime.abort()
    })
    expect(await startFromPhone(h.env, 'conversation', 'phone')).toBe(false)
    expect(h.controller.calls.some((call) => call.name === 'startSession')).toBe(false)
  })

  it('Start sheet → saves mode + mic, calls controller.startSession, opens the live view; no prep note field', async () => {
    const h = await harness()
    await click($('[data-testid="home-start"]'))
    expect(top().dataset.modal).toBe('1')
    await ion($('[data-testid="start-modes"]'), 'ionChange', { value: 'lecture' })
    expect(top().querySelector('[data-testid="start-prep"]')).toBeNull()
    expect(top().textContent).not.toContain('準備メモ')
    await ion($('[data-testid="mic-segment"]'), 'ionChange', { value: 'phone' })
    await click($('[data-testid="start-go"]'))
    await settle()
    const call = h.controller.calls.find((c) => c.name === 'startSession')
    expect(call?.args[0]).toEqual({ modeId: 'lecture', mic: 'phone' })
    expect(h.store.get().settings).toMatchObject({ mic: 'phone', activeModeId: 'lecture' })
    expect(document.querySelector('[data-modal]')).toBeNull()
    expect($('[data-testid="lens-status"]').textContent).toContain(STATUS_TEXT.listening)
  })

  it('idle unconfirmed mic close (SPEC §17.3): Home card 再試行 calls retryMic (close only)', async () => {
    const h = await harness()
    expect(document.querySelector('[data-testid="mic-close-error"]')).toBeNull()
    h.controller.setState({ micCloseError: true, micCloseSource: 'phone' })
    await settle()
    expect($('[data-testid="mic-close-error"]').textContent).toContain('スマホのマイク')
    await click($('[data-testid="mic-close-retry"]'))
    await settle()
    expect(h.controller.calls.some((c) => c.name === 'retryMic')).toBe(true)
  })

  it('keeps the fixed captions row separate after a custom 字幕 category moves on the Start sheet', async () => {
    const h = await harness()
    const original = h.store.get().modes.map((m) => m.id)
    await h.store.saveMode({ ...newCustomMode('study', 4), name: '予習', category: '字幕' })
    await h.store.saveMode({ ...newCustomMode('work', 5), name: '報告', category: '仕事' })
    await click($('[data-testid="home-start"]'))
    const groups = () =>
      [...$('[data-testid="start-modes"]').querySelectorAll('ion-list')].map((list) => [
        list.querySelector('ion-list-header')?.textContent,
        ...[...list.querySelectorAll<HTMLElement>('ion-radio')].map((r) => r.dataset.mode),
      ])
    expect(groups().slice(-3)).toEqual([
      ['字幕', 'study'],
      ['仕事', 'work'],
      [undefined, CAPTIONS_ONLY_ID],
    ])
    await h.store.reorderModes(['work', 'study', ...original])
    await settle()
    expect(groups().slice(0, 2)).toEqual([
      ['仕事', 'work'],
      ['字幕', 'study'],
    ])
    expect(groups().at(-1)).toEqual([undefined, CAPTIONS_ONLY_ID])
    await ion($('[data-testid="start-modes"]'), 'ionChange', { value: CAPTIONS_ONLY_ID })
    await click($('[data-testid="start-go"]'))
    expect(h.controller.calls[0]?.args[0]).toMatchObject({ modeId: CAPTIONS_ONLY_ID })
    expect(h.store.get().settings.activeModeId).toBe('conversation')
  })

  it('shows the no-save description only on the fixed 字幕のみ row when the names match', async () => {
    const h = await harness()
    await h.store.saveMode({ ...newCustomMode('custom', 4), name: '字幕のみ' })
    await click($('[data-testid="home-start"]'))
    expect($('[data-mode="custom"]').textContent).toBe('字幕のみ')
    const label = $('[data-mode="captions-only"] ion-label')
    expect(label.textContent).toContain('AI回答なし　アプリに保存しません')
    // The Ionic radio's label wrapper defaults to nowrap, which clips the warning on narrow phones.
    expect(label.style.whiteSpace).toBe('normal')
    await ion($('[data-testid="start-modes"]'), 'ionChange', { value: 'custom' })
    await click($('[data-testid="start-go"]'))
    expect(h.controller.calls[0]?.args[0]).toMatchObject({ modeId: 'custom' })
  })

  it('shows both missing keys and a missing model together', async () => {
    const s = configured()
    await harness({
      ...s,
      sttProviders: s.sttProviders.map((r) => ({ ...r, endpoint: { ...r.endpoint, apiKey: '' } })),
      llmProviders: s.llmProviders.map((r) => ({ ...r, model: '', endpoint: { ...r.endpoint, apiKey: '' } })),
    })
    expect(top().textContent).toContain('音声認識のAPIキーを入力してください')
    expect(top().textContent).toContain('会話サポート用AIのAPIキーを入力してください')
    expect(top().textContent).toContain('会話サポート用AIのモデル名を入力してください')
  })

  it('refreshes the paused start date on Home after a zone change', async () => {
    const original = Intl.DateTimeFormat().resolvedOptions()
    const zone = vi
      .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
      .mockReturnValue({ ...original, timeZone: 'Asia/Tokyo' })
    try {
      const h = await harness()
      await click($('[data-testid="home-start"]'))
      await click($('[data-testid="start-go"]'))
      h.controller.patchLive({ phase: 'paused', startedAt: 0 })
      await click($('[data-testid="minimize"]'))
      expect($('[data-testid=resume-card]').textContent).toContain('1/1(')
      zone.mockReturnValue({ ...original, timeZone: 'America/Los_Angeles' })
      window.dispatchEvent(new Event('pageshow'))
      await vi.waitFor(() => expect($('[data-testid=resume-card]').textContent).toContain('12/31('))
    } finally {
      zone.mockRestore()
    }
  })

  it('uses restored AI choices for the home setup warning', async () => {
    const h = await harness()
    await click($('[data-testid="home-start"]'))
    await click($('[data-testid="start-go"]'))
    h.controller.patchLive({ phase: 'paused', ai: { showSupport: false, showMinutes: false } })
    await click($('[data-testid="minimize"]'))
    await h.store.update((s) => ({ ...s, activeLlmId: null }))
    await settle()
    expect(top().textContent).not.toContain('AIの接続先を選んでください')
    h.controller.patchLive({ ai: { showSupport: false, showMinutes: true } })
    await settle()
    expect(top().textContent).toContain('議事録用AIの接続先を選んでください')
    expect(top().textContent).not.toContain('AIのヒントを使うには')
  })

  it.each(['音声認識', '会話サポート用AI', '議事録用AI'])(
    'identifies the missing key for %s on Home and Start',
    async (label) => {
      const s = configured()
      const h = await harness({
        ...s,
        display: { ...s.display, showSupport: label === '会話サポート用AI', showMinutes: label === '議事録用AI' },
        sttProviders: s.sttProviders.map((r) =>
          label === '音声認識' ? { ...r, endpoint: { ...r.endpoint, apiKey: '' } } : r,
        ),
        llmProviders: s.llmProviders.map((r) => ({ ...r, endpoint: { ...r.endpoint, apiKey: '' } })),
      })
      const msg = `${label}のAPIキーを入力してください`
      expect(top().textContent).toContain(msg)
      await click($('[data-testid="home-start"]'))
      expect(top().textContent).toContain(msg)
      expect(h.controller.calls).toHaveLength(0)
    },
  )

  it('Start sheet blocks start with incomplete settings and points to 設定', async () => {
    const h = await harness(configured({ activeLlmId: null }))
    await click($('[data-testid="home-start"]'))
    expect(disabled($('[data-testid="start-go"]'))).toBe(true)
    expect(top().textContent).toContain('会話サポート用AIの接続先を選んでください')
    // 字幕のみ needs no LLM
    await ion($('[data-testid="start-modes"]'), 'ionChange', { value: CAPTIONS_ONLY_ID })
    expect(disabled($('[data-testid="start-go"]'))).toBe(false)
    expect(h.controller.calls).toHaveLength(0)
  })

  it('字幕のみ shortcut starts captions-only immediately (I-098c)', async () => {
    const h = await harness()
    await click($('[data-testid="captions-shortcut"]'))
    expect(h.controller.calls[0]?.args[0]).toMatchObject({ modeId: CAPTIONS_ONLY_ID })
    expect(h.controller.calls[0]?.args[0]).not.toHaveProperty('prepNote')
    expect(top().querySelector('[data-testid="cue-state"]')).toBeNull()
    expect(top().querySelector('[data-testid="quick-actions"]')).toBeNull()
  })

  it('controller errors become a toast, not a stack', async () => {
    const h = await harness()
    h.controller.startSession = async () => {
      throw new Error('マイクを開けません\n    at secret (file.ts:1)')
    }
    await click($('[data-testid="captions-shortcut"]'))
    expect(h.overlays.toasts.at(-1)).toEqual({ message: 'マイクを開けません', tone: 'danger' })
  })

  it('update note shows after a version change and is dismissible (I-098a)', async () => {
    const h = await harness(configured({ lastSeenVersion: '0.0.1' }), '0.2.0')
    expect($('[data-testid="update-note"]').textContent).toContain('0.2.0')
    await click(byText('閉じる', 'ion-button'))
    expect(h.store.get().settings.lastSeenVersion).toBe('0.2.0')
    expect(top().querySelector('[data-testid="update-note"]')).toBeNull()
  })

  it('onboarding opens on first run and 閉じる marks it done', async () => {
    const h = await harness(configured({ onboarded: false }))
    expect(top().dataset.modal).toBe('1')
    await click($('[data-testid="ob-start"]'))
    expect(top().textContent).toContain('ヒントを作るAIを選び')
    await click($('[data-testid="ob-close"]'))
    expect(h.store.get().settings.onboarded).toBe(true)
    expect(document.querySelector('[data-modal]')).toBeNull()
  })

  it('can select Soniox on first run without carrying over the Deepgram key', async () => {
    const h = await harness(configured({ onboarded: false }))
    await click($('[data-testid="ob-start"]'))
    await click($('[data-testid="ob-skip"]'))
    await ion($('[data-testid="ob-stt"]'), 'ionChange', { value: 'soniox' })
    expect(disabled($('[data-testid="save-provider"]'))).toBe(true)
    await input($('[data-field="apiKey"]'), 'fixture')
    await click($('[data-testid="save-provider"]'))
    const s = h.store.get().settings
    expect(s.sttProviders.find((r) => r.id === s.activeSttId)).toMatchObject({
      presetId: 'soniox',
      endpoint: { apiKey: 'fixture' },
    })
    expect(disabled($('[data-testid="ob-next"]'))).toBe(false)
  })
  it('onboarding STT step with no STT records offers an unsaved draft and stays skippable (§11)', async () => {
    const h = await harness(configured({ onboarded: false, sttProviders: [], activeSttId: null }))
    await click($('[data-testid="ob-start"]'))
    await click($('[data-testid="ob-skip"]'))
    expect(top().querySelector('ion-content')?.getAttribute('data-step')).toBe('2')
    expect($('[data-testid="provider-form"]')).toBeTruthy()
    expect(h.store.get().settings.sttProviders).toHaveLength(0) // draft only
    await input($('[data-field="apiKey"]'), 'sk-test-xxxx-stt-9999')
    await click($('[data-testid="save-provider"]'))
    const s = h.store.get().settings
    expect(s.sttProviders).toHaveLength(1)
    expect(s.activeSttId).toBe(s.sttProviders[0]?.id)
    expect(disabled($('[data-testid="ob-next"]'))).toBe(false)
    await click($('[data-testid="ob-skip"]'))
    expect(top().querySelector('ion-content')?.getAttribute('data-step')).toBe('3')
  })
})

describe('live session view', () => {
  async function live() {
    const h = await harness()
    await click($('[data-testid="captions-shortcut"]'))
    await h.controller.end()
    await settle()
    // ended elsewhere → live view closes itself
    await click($('[data-testid="home-start"]'))
    await click($('[data-testid="start-go"]'))
    await settle()
    return h
  }

  it.each([true, false])(
    'binds tab audio permission to the current comparison and storage policy (%s)',
    async (persisted) => {
      const providers = await import('../src/providers')
      const enabled = vi.spyOn(providers, 'BROWSER_AUDIO', 'get').mockReturnValue(true)
      const relay = vi.spyOn(providers, 'browserSocketUrl').mockReturnValue('wss://relay.invalid/browser')
      try {
        const h = await live()
        const join = vi.fn(() => true),
          approve = vi.fn(),
          stop = vi.fn()
        Object.assign(h.env.controller, { joinBrowserTab: join, approveTab: approve, stopTab: stop })
        h.controller.patchLive({ persisted, translating: true })
        await settle()
        const id = h.controller.getState().live!.id
        await click(byText('タブに接続', 'ion-button'))
        expect(join).not.toHaveBeenCalled()
        const panel = byText('PCのタブ音声', 'ion-label').closest('ion-list')!
        await input(panel.querySelector('ion-input')!, 'abc234')
        await click(byText('タブに接続', 'ion-button'))
        expect(join).toHaveBeenCalledWith(id, expect.anything(), 'ABC234')
        const compare = 'a'.repeat(32)
        h.controller.patchLive({
          browserTab: {
            connected: true,
            stage: { kind: 'verify', compare },
            loss: false,
            notice: '接続中',
            translating: false,
          },
        })
        await settle()
        const action = byText('一致を確認して音声認識を許可', 'ion-button')
        expect(disabled(action)).toBe(persisted)
        if (persisted) await ion(byText('タブの発言を履歴に保存する', 'ion-checkbox'), 'ionChange', { checked: true })
        expect(disabled(action)).toBe(false)
        await click(action)
        expect(approve).toHaveBeenCalledWith(id, compare, persisted, false)
        await click(byText('タブ接続を停止', 'ion-button'))
        expect(stop).toHaveBeenCalledWith(id)
      } finally {
        enabled.mockRestore()
        relay.mockRestore()
      }
    },
  )
  it.each(['accept', 'cancel', 'leave', 'stop'] as const)('§132 explicit live agent confirmation %s', async (mode) => {
    const h = await live()
    const id = crypto.randomUUID()
    const row = {
      id,
      kind: 'model' as const,
      label: '確認用',
      model: 'example-model',
      endpoint: agentEdit(undefined, 'model', 'https://api.openai.com', 'synthetic-first'),
    }
    const sent = vi.fn()
    const liveAgent: NonNullable<import('../src/ui/controller').AppController['liveAgent']> = async (
      _id,
      _s,
      signal,
      visible,
      confirm,
    ) => {
      const ok = await Promise.race([
        confirm('固定した本文'),
        new Promise<boolean>((resolve) => signal.addEventListener('abort', () => resolve(false))),
      ])
      if (!ok || !visible()) return { message: '中止' }
      sent()
      if (mode === 'stop') {
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()))
        return { message: '受信を終了しました。接続先で実行結果を確認してください。' }
      }
      return { message: '完了', reply: '回答を確認' }
    }
    Object.assign(h.controller, { liveAgent })
    await h.store.update((s) => ({ ...s, agents: [row], defaultAgentId: id }))
    await settle()
    await click($('[data-testid=live-agent]'))
    expect(top().textContent).toContain('固定した本文')
    expect(top().textContent).toContain('example-model')
    expect(top().textContent).toContain('https://api.openai.com')
    expect(top().textContent).not.toContain('synthetic-first')
    const approve = $('[data-testid=live-agent-send]')
    expect(sent).not.toHaveBeenCalled()
    if (mode === 'leave') h.env.nav.selectTab('settings')
    if (mode === 'cancel') await click(byText('中止', 'ion-button'))
    await settle()
    await click(approve)
    await settle()
    if (mode === 'stop') {
      await click(byText('中止', 'ion-button'))
      await settle()
      expect(top().textContent).not.toContain('回答を待っています')
      expect(top().textContent).toContain('受信を終了しました')
    }
    expect(sent).toHaveBeenCalledTimes(mode === 'accept' || mode === 'stop' ? 1 : 0)
    if (mode === 'accept') expect(top().textContent).toContain('回答を確認')
  })
  it('§119 identifies memory-only notes on the phone', async () => {
    const h = await live()
    h.controller.patchLive({ ringNotes: ['local draft'], persisted: false })
    await settle()
    expect(top().textContent).toContain('local draft')
    expect(top().textContent).toContain('会話が終わると消えます')
  })
  it('preserves live draft edits on minimize and avoids following speech while editing', async () => {
    const h = await live()
    const draft = { id: 'one', body: '原文', from: 1, through: 2, sources: [] }
    const followup = {
      draft,
      busy: false,
      message: '編集済み',
      spent: 0,
      total: 0,
      previous: { message: '作成しました。', spent: 2 },
    }
    h.env.controller.liveDraft = async () => {}
    h.env.controller.editLiveDraft = (id, body) =>
      h.controller.patchLive({ followup: { ...followup, draft: { ...draft, id, body } } })
    h.controller.patchLive({ followup })
    await settle()
    await ion($('[data-testid=live-tabs]'), 'ionChange', { value: 'transcript' })
    const scroll = vi.fn()
    Object.assign(top().querySelector('ion-content')!, { scrollToBottom: scroll })
    expect(top().textContent).toContain('前回の利用回数 2回')
    const editor = $('[data-testid=draft-body]')
    editor.tabIndex = 0
    editor.focus()
    await input(editor, '手直し')
    h.controller.patchLive({ transcript: [{ id: 1, at: 10, speaker: 'self', text: '追記', final: true }] })
    await settle()
    expect(scroll).not.toHaveBeenCalled()
    await click($('[data-testid=minimize]'))
    await click($('[data-testid=live-banner]'))
    expect($('[data-testid=draft-body]').getAttribute('value')).toBe('手直し')
  })
  it.each([false, true])('shows the transcript without support, minutes=%s', async (showMinutes) => {
    const h = await harness(
      configured({ display: { ...configured().display, showSupport: false, showMinutes, transcriptStrip: false } }),
    )
    await click($('[data-testid="home-start"]'))
    await click($('[data-testid="start-go"]'))
    await settle()
    h.controller.tick()
    await settle()
    expect($('[data-testid="live-transcript"]').textContent).toBeTruthy()
    expect(
      top().querySelector(
        '[data-testid="quick-actions"],[data-testid="cue-state"],ion-segment-button[value="cues"],ion-segment-button[value="ask"]',
      ),
    ).toBeNull()
    expect(!!top().querySelector('[data-testid="live-tabs"]')).toBe(showMinutes)
  })

  it.each([
    ['live-question', '話者２は例示名。'],
    ['guidance', 'speaker 2 is 例示名'],
  ])('§61 confirms a roster rename from %s locally', async (field, text) => {
    const h = await live()
    h.controller.patchLive({
      participants: [
        { id: 'a', name: '一人目' },
        { id: 'b', name: '二人目' },
      ],
      speakerRevision: 3,
    })
    const edit = vi.fn(async () => true)
    h.env.controller.editSpeakers = edit
    await ion($('[data-testid=live-tabs]'), 'ionChange', { value: 'ask' })
    const box = $('[data-testid=' + field + ']')
    await input(box, '話者2は何を決めた？')
    expect(top().querySelector('[data-testid=speaker-editor]')).toBeNull()
    await input(box, text!)
    expect(edit).not.toHaveBeenCalled()
    expect($('[data-testid=speaker-editor]').textContent).toContain('話者2・二人目')
    expect(
      top().querySelector(field === 'guidance' ? '[data-testid=apply-guidance]' : '[data-testid=ask-live]'),
    ).toBeNull()
    await click($('[data-testid=confirm-speakers]'))
    await settle()
    expect(edit).toHaveBeenCalledWith(
      h.controller.getState().live!.id,
      { revision: 3, lines: [], target: 2, name: '例示名' },
      expect.any(Function),
    )
  })
  it.each(['unknown', 'other'] as const)(
    '§143 keeps provisional names off anonymous, partial and assigned lines for %s',
    async (speaker) => {
      const h = await live()
      const dismiss = vi.fn()
      h.env.controller.dismissEstimate = dismiss
      const transcript = [1, 2, 3, 4, 5].map((id) => ({
        id,
        at: id,
        speaker,
        text: '行' + id,
        final: id !== 5,
        ...(id === 4 && { participantId: 'p' }),
      }))
      h.controller.patchLive({
        estimates: new Map([
          [1, '仮名甲'],
          [3, '仮名乙'],
          [4, '誤り'],
          [5, '誤り'],
        ]),
        transcript,
        participants: [{ id: 'p', name: '手動' }],
      })
      await ion($('[data-testid=live-tabs]'), 'ionChange', { value: 'transcript' })
      const tr = $('[data-testid=live-transcript]')
      const turns = tr.querySelectorAll('.turn')
      expect(turns).toHaveLength(5)
      expect(turns[0]?.textContent).toContain('推定・仮名甲')
      expect(turns[1]?.textContent).not.toContain('推定')
      expect(turns[2]?.textContent).toContain('推定・仮名乙')
      expect(turns[3]?.textContent).toContain('手動')
      expect(tr.textContent).not.toContain('誤り')
      await click($('[data-testid=live-transcript] ion-button'))
      expect(dismiss).toHaveBeenCalledWith(h.controller.getState().live!.id, 1)
      h.controller.patchLive({ estimates: new Map([[1, { temporary: '仮名甲' }]]) })
      await settle()
      expect(tr.textContent).toContain('無記名の推定・仮名甲')
      h.controller.patchLive({ estimates: new Map() })
      await settle()
      expect(tr.textContent).not.toContain('仮名')
    },
  )
  it('§143 requires fresh consent before starting phone matching', async () => {
    const h = await live()
    const { voiceRevision } = await import('../src/stt/model')
    const mode = h.controller.getState().live!.mode
    const start = vi.fn(() => true)
    h.env.controller.beginMatching = start
    h.controller.patchLive({ voiceConsent: 'consent' })
    await h.db.voiceModel.put({ id: 'state', generation: 'one', revision: voiceRevision })
    await h.db.voices.add({
      id: 'v',
      modeId: mode.id,
      name: '仮名',
      revision: voiceRevision,
      consentAt: 1,
      self: false,
      vector: new Float32Array(256),
    })
    const label = '登録した声で話者を推定'
    await vi.waitFor(() => expect(top().textContent).toContain(label))
    h.overlays.confirmAnswers.push(false, true)
    await click(byText(label, 'ion-button'))
    expect(start).not.toHaveBeenCalled()
    expect(h.overlays.confirmMessages.at(-1)).toContain(mode.name)
    expect(h.overlays.confirmMessages.at(-1)).toContain('全員の同意')
    await click(byText(label, 'ion-button'))
    expect(start).toHaveBeenCalledExactlyOnceWith('consent', 'one')
  })
  it.each(['synthetic', 'renamed'])('§144 only offers enrollment in a persistent matching mode (%s)', async (why) => {
    const h = await live()
    const { voiceRevision } = await import('../src/stt/model')
    const mode = h.controller.getState().live!.mode
    const label = '登録した声で話者を推定'
    h.controller.patchLive({ voiceConsent: 'token' })
    await h.db.voiceModel.put({ id: 'state', generation: 'first', revision: voiceRevision })
    await vi.waitFor(() => expect(top().textContent).toContain(label))
    h.controller.patchLive({
      mode: why === 'synthetic' ? { ...mode, id: CAPTIONS_ONLY_ID } : { ...mode, name: '変更後' },
    })
    await vi.waitFor(() => expect(top().textContent).not.toContain(label))
  })
  it('§144 offers separate permission and replacement only on an assigned selection', async () => {
    const h = await live()
    const line = { id: 1, at: 20, speaker: 'unknown' as const, text: '例の発言', final: true, participantId: 'b' }
    h.controller.patchLive({
      transcript: [line],
      voiceState: 'ready',
      speakerRevision: 3,
      participants: [
        { id: 'a', name: '例' },
        { id: 'b', name: '例' },
      ],
    })
    const learn = vi.fn<NonNullable<typeof h.env.controller.learnVoice>>(async (_req, signal, active, confirm) => {
      expect(active()).toBe(true)
      for (const saving of [false, true]) {
        if (!(await confirm({ signal, who: '話者2', seconds: 15, replacing: true, saving }))) return '取消'
      }
      return '登録済み'
    })
    h.env.controller.learnVoice = learn
    await ion($('[data-testid=live-tabs]'), 'ionChange', { value: 'ask' })
    await click($('[data-testid=edit-speakers]'))
    await ion($('[data-line="1"]'), 'ionChange', { checked: true })
    await ion($('[data-testid=speaker-choice]'), 'ionChange', { value: '1' })
    const label = 'ほかの人の声を覚える'
    expect(top().textContent).not.toContain(label)
    await ion($('[data-testid=speaker-choice]'), 'ionChange', { value: '2' })
    h.overlays.confirmAnswers.push(false, true, true)
    await click(byText(label, 'ion-button'))
    expect(top().textContent).toContain('取消')
    await click(byText(label, 'ion-button'))
    expect(learn.mock.calls[1]?.[0]).toEqual({
      session: h.controller.getState().live!.id,
      ids: [1],
      participant: 'b',
      self: false,
      revision: 3,
    })
    expect(h.overlays.confirmMessages.at(-1)).toContain('以前の特徴')
    expect(top().textContent).toContain('登録済み')
  })
  it('shows both pending sources and separates identical speaker labels for tab speech', async () => {
    const h = await live()
    const mic = { id: 1, at: 10, speaker: 'other' as const, text: '会場', final: true }
    const tab = { ...mic, id: 2, at: 20, text: '遠隔', source: 'tab' as const }
    h.controller.patchLive({
      transcript: [
        mic,
        tab,
        { ...mic, id: 3, final: false, text: '未確定一' },
        { ...tab, id: -1, final: false, text: '未確定二' },
      ],
      estimates: new Map([[2, '誤推定']]),
    })
    await ion($('[data-testid=live-tabs]'), 'ionChange', { value: 'transcript' })
    const view = $('[data-testid=live-transcript]')
    expect(view.querySelectorAll('.turn')).toHaveLength(4)
    expect(view.textContent).toContain('未確定一')
    expect(view.textContent).toContain('未確定二')
    expect(view.textContent).toContain('タブ')
    expect(view.textContent).not.toContain('誤推定')
  })
  it('§61 holds the selected final across incoming speech and separates labels in the transcript', async () => {
    const h = await live()
    const initial = { id: 1, at: 20, speaker: 'other' as const, text: '最初', final: true }
    const second = { ...initial, id: 2, at: 21, text: '未確定', final: false }
    h.controller.patchLive({ transcript: [initial, second] })
    const edit = vi.fn(async () => false)
    h.env.controller.editSpeakers = edit
    await ion($('[data-testid=live-tabs]'), 'ionChange', { value: 'ask' })
    await click($('[data-testid=edit-speakers]'))
    expect($('[data-testid=speaker-editor]').textContent).not.toContain('未確定')
    await input($('[data-testid=speaker-name]'), '例示名')
    await ion($('[data-line="1"]'), 'ionChange', { checked: true })
    const final = { ...second, text: '次の発言', final: true }
    h.controller.patchLive({ transcript: [initial, final] })
    await settle()
    await click($('[data-testid=confirm-speakers]'))
    await settle()
    expect(edit).toHaveBeenCalledWith(
      h.controller.getState().live!.id,
      { revision: 0, lines: [1], target: 1, name: '例示名' },
      expect.any(Function),
    )
    expect(top().textContent).toContain('変更できません')
    h.controller.patchLive({
      participants: [{ id: 'p', name: '例示名' }],
      transcript: [{ ...initial, participantId: 'p' }, final],
    })
    await ion($('[data-testid=live-tabs]'), 'ionChange', { value: 'transcript' })
    const turns = $('[data-testid=live-transcript]').querySelectorAll('.turn')
    expect(turns).toHaveLength(2)
    expect(turns[0]?.textContent).toContain('話者1・例示名')
    expect(turns[1]?.textContent).not.toContain('例示名')
  })
  it('shows the local dictation time limit and the final recognition wait', async () => {
    const h = await live()
    await h.store.update((s) => ({ ...s, localSpeech: 'ja' }))
    let end!: () => void
    const finishing = new Promise<void>((resolve) => {
      end = resolve
    })
    const handle = {
      finish: end,
      cancel: vi.fn(),
      result: new Promise<{ text: string }>(() => {}),
      finishingSignal: finishing,
    }
    h.env.controller.dictate = () => handle
    await ion($('[data-testid=live-tabs]'), 'ionChange', { value: 'ask' })
    await click($('[data-testid=voice-question] [data-testid=begin-voice]'))
    expect($('[data-testid=voice-question]').textContent).not.toContain('約2秒')
    end()
    await settle()
    expect($('[data-testid=voice-question]').textContent).toContain('認識結果を待っています')
  })
  it('§62 cancels on leaving Ask and ignores the old result after returning', async () => {
    const h = await live()
    let finish!: (v: { text: string }) => void
    const result = new Promise<{ text: string }>((resolve) => {
      finish = resolve
    })
    const cancel = vi.fn()
    h.env.controller.dictate = () => ({ finish: vi.fn(), cancel, result })
    const tab = (value: string) => ion($('[data-testid=live-tabs]'), 'ionChange', { value })
    await tab('ask')
    await click($('[data-testid=voice-question] [data-testid=begin-voice]'))
    await tab('transcript')
    expect(cancel).toHaveBeenCalledOnce()
    await tab('ask')
    finish({ text: '古い指示' })
    await settle()
    expect(top().textContent).not.toContain('古い指示')
    expect(top().querySelector('[data-testid=use-voice]')).toBeNull()
  })
  it.each(['question', 'guidance'])(
    '§62 reviews %s speech before replacing text and confirming a command',
    async (field) => {
      const h = await live()
      const act = vi.fn(async () => true)
      h.env.controller.controlLive = act
      h.env.controller.dictate = () => ({
        finish: vi.fn(),
        cancel: vi.fn(),
        result: Promise.resolve({ text: 'ヒントを減らして' }),
      })
      await ion($('[data-testid=live-tabs]'), 'ionChange', { value: 'ask' })
      const selector = '[data-testid=voice-' + field + '] '
      await click($(selector + '[data-testid=begin-voice]'))
      await settle()
      expect(top().querySelector('[data-testid=live-control]')).toBeNull()
      await click($(selector + '[data-testid=use-voice]'))
      expect(act).not.toHaveBeenCalled()
      await click($('[data-testid=live-control]'))
      expect(act).toHaveBeenCalledWith(h.controller.getState().live!.id, 'fewer')
    },
  )
  it.each([
    ['guidance', 'ヒントを十 分止めて。', 'pauseHints'],
    ['live-question', 'ヒントを、10分止めて。', 'pauseHints'],
    ['live-question', 'ヒントを１０分止めて。', 'pauseHints'],
    ['guidance', 'ヒントを減らして', 'fewer'],
    ['live-question', 'pause the session', 'pauseRecording'],
    ['guidance', 'ヒントの頻度を元に戻して', 'normal'],
  ])('§57 confirms %s %s locally even without an AI', async (field, text, command) => {
    const h = await live()
    const act = vi.fn(async () => true)
    h.env.controller.controlLive = act
    const apply = vi.fn(() => true)
    h.env.controller.setGuidance = apply
    await ion($('[data-testid=live-tabs]'), 'ionChange', { value: 'ask' })
    const box = $('[data-testid=' + field + ']')
    for (const other of [
      '「録音を一時停止」',
      'ヒントを減らしていい？',
      'ヒントを減らさないで',
      'do not pause the session',
    ]) {
      await input(box, other)
      expect(top().querySelector('[data-testid=live-control]')).toBeNull()
    }
    await input(box, text)
    expect(act).not.toHaveBeenCalled()
    expect(
      top().querySelector(field === 'guidance' ? '[data-testid=apply-guidance]' : '[data-testid=ask-live]'),
    ).toBeNull()
    await click($('[data-testid=live-control]'))
    await settle()
    expect(act).toHaveBeenCalledWith(h.controller.getState().live!.id, command)
    expect(apply).not.toHaveBeenCalled()
  })
  it('§216 shows the exact excerpt, respects cancellation and allows immediate unpin', async () => {
    const h = await live()
    const note = {
      id: crypto.randomUUID(),
      sessionId: crypto.randomUUID(),
      speech: '先頭' + '文'.repeat(598) + '非表示末尾',
      created: 1,
      incomplete: false,
    }
    await h.db.vault.add(note)
    const pin = vi.fn(async () => {
      h.controller.patchLive({ vaultPinned: true })
      return true
    })
    h.env.controller.pinNote = pin
    h.env.controller.unpinNote = () => h.controller.patchLive({ vaultPinned: false })
    await ion($('[data-testid=live-tabs]'), 'ionChange', { value: 'ask' })
    const button = (label: string) => byText(label, 'ion-button')
    await click(button('保管庫からヒント用のノートを選ぶ'))
    await vi.waitFor(() => $('[data-testid=pin-choice]'))
    await click($('[data-testid=pin-choice]'))
    expect(top().textContent).toContain(note.speech.slice(0, 600))
    expect(top().textContent).not.toContain('非表示末尾')
    h.overlays.confirmAnswers.push(false, true)
    await click(button('固定内容を確認'))
    expect(pin).not.toHaveBeenCalled()
    await click(button('固定内容を確認'))
    expect(pin).toHaveBeenCalledOnce()
    await click(button('固定を解除'))
    expect(h.controller.getState().live?.vaultPinned).toBe(false)
    expect(button('保管庫からヒント用のノートを選ぶ')).toBeTruthy()
    await click(button('保管庫からヒント用のノートを選ぶ'))
    await vi.waitFor(() => $('[data-testid=pin-choice]'))
    h.controller.patchLive({ cueState: 'paused' })
    await settle()
    h.controller.patchLive({ cueState: 'on' })
    await settle()
    expect(button('保管庫からヒント用のノートを選ぶ')).toBeTruthy()
  })
  it('§57 discloses the translation pause and does not overwrite edits or report a stale recording pause', async () => {
    const h = await live()
    h.controller.patchLive({ translating: true })
    await ion($('[data-testid=live-tabs]'), 'ionChange', { value: 'ask' })
    const box = $('[data-testid=guidance]')
    await input(box, 'ヒントを10分止めて')
    expect(top().textContent).toContain('自動翻訳も10分間停止')
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    h.env.controller.controlLive = async () => {
      h.controller.patchLive({ phase: 'paused' })
      await gate
      return true
    }
    await input(box, '録音を一時停止')
    await click($('[data-testid=live-control]'))
    await settle()
    await input($('[data-testid=guidance]'), '新しい指示')
    h.controller.patchLive({ phase: 'live' })
    release()
    await settle()
    await click($('[data-testid=apply-guidance]'))
    expect(h.controller.getState().live?.guidance).toBe('新しい指示')
    expect(h.overlays.toasts.map((t) => t.message)).not.toContain('録音を一時停止しました。')
  })
  it('§57 shows reduced frequency and restores it independently of quiet display', async () => {
    const h = await live()
    h.controller.patchLive({ cueState: 'quiet' })
    await ion($('[data-testid=live-tabs]'), 'ionChange', { value: 'ask' })
    await input($('[data-testid=live-question]'), 'fewer')
    await click($('[data-testid=live-control]'))
    await settle()
    expect(top().textContent).toContain('自動ヒントの確認は最短12秒間隔')
    await click($('[data-testid=undo-fewer]'))
    await settle()
    expect(h.controller.getState().live).toMatchObject({ cueState: 'quiet', fewerHints: false })
    expect(top().querySelector('[data-testid=undo-fewer]')).toBeNull()
  })
  it.each([false, true])('§60 shows settled usage unless the question changed=%s', async (changed) => {
    const h = await live()
    let release = (_n: number) => {}
    const pendingSpent = new Promise<number>((r) => {
      release = r
    })
    h.env.controller.askLive = async () => ({ spent: 0, pendingSpent, message: '質問を中止しました。' })
    await ion($('[data-testid=live-tabs]'), 'ionChange', { value: 'ask' })
    await input($('[data-testid=live-question]'), '日程は？')
    await click($('[data-testid=ask-live]'))
    await settle()
    expect(top().textContent).toContain('集計中')
    expect(top().textContent).not.toContain('今回のAI利用 0回')
    if (changed) await input($('[data-testid=live-question]'), '別の質問')
    release(1)
    await settle()
    expect(top().textContent?.includes('今回のAI利用 1回')).toBe(!changed)
  })
  it('§60 discloses paid search and clears plain text links on pagehide', async () => {
    const h = await live()
    const { applyEndpointEdit } = await import('../src/config')
    const { TAVILY } = await import('../src/providers')
    await h.store.update((s) => ({
      ...s,
      search: { ...s.search, enabled: true, tavily: applyEndpointEdit(s.search.tavily, TAVILY, 'fixture-only') },
    }))
    h.env.controller.askLive = async () => ({
      message: '引用元と照合しました。',
      spent: 3,
      valid: async () => true,
      web: { mark: 'ウェブ参照', sources: [{ title: '開催案内', url: 'https://example.invalid/page' }] },
      answer: [{ text: 'ウェブでは水曜です。', sources: [{ quote: '水曜', web: 1 }] }],
    })
    await ion($('[data-testid=live-tabs]'), 'ionChange', { value: 'ask' })
    expect(top().textContent).toContain('合計最大3回')
    expect(top().textContent).toContain('Tavily')
    await input($('[data-testid=live-question]'), '日程は？')
    await click($('[data-testid=ask-live]'))
    await settle()
    expect(top().textContent).toContain('ウェブ参照')
    expect(top().textContent).toContain('https://example.invalid/page')
    expect(top().querySelector('a[href*="example.invalid"]')).toBeNull()
    expect($('[data-testid=live-answer]').textContent).toContain('ウェブ出典 1')
    window.dispatchEvent(new Event('pagehide'))
    await vi.waitFor(() => expect(top().textContent).toContain('回答を消しました'))
    expect(top().textContent).not.toContain('example.invalid')
  })
  it.each(['delete', 'hide'])('§59 removes the historical citation and answer on %s', async (why) => {
    const h = await live()
    await h.db.notes.add({ kind: 'note', id: 'sample', version: 'v', body: '木曜', title: '納期メモ', updatedAt: 1 })
    h.env.controller.askLive = async () => ({
      spent: 2,
      message: '確認済み',
      memoryCount: 1,
      valid: async () => !!(await h.db.notes.get('sample')),
      answer: [{ text: '木曜です。', sources: [{ quote: '木曜', memory: 'ノート', label: '納期メモ', at: 1 }] }],
    })
    await ion($('[data-testid=live-tabs]'), 'ionChange', { value: 'ask' })
    expect(top().textContent).toContain('全モード')
    await input($('[data-testid=live-question]'), '納期は？')
    await click($('[data-testid=ask-live]'))
    await settle()
    expect($('[data-testid=live-answer]').textContent).toContain('納期メモ')
    if (why === 'delete') await h.db.notes.delete('sample')
    else window.dispatchEvent(new Event('pagehide'))
    await vi.waitFor(() => expect(top().textContent).toContain('回答を消しました'))
    expect(top().textContent).not.toContain('木曜')
    expect(top().textContent).toContain('今回のAI利用 2回')
  })
  it('§58 distinguishes the excerpt title and position from a live speech citation', async () => {
    const h = await live()
    h.controller.patchLive({ mode: { ...h.controller.getState().live!.mode, useReferences: true } })
    h.env.controller.askLive = async () => ({
      message: '引用元と照合しました。',
      spent: 2,
      documents: 'matched',
      answer: [
        {
          text: '資料は水曜、発言は木曜です。',
          sources: [
            { title: '日程表', position: 721, quote: '日程\n納期\t水曜' },
            { speaker: 'unknown', at: 100, quote: '木曜' },
          ],
        },
      ],
    })
    await ion($('[data-testid=live-tabs]'), 'ionChange', { value: 'ask' })
    expect(top().textContent).toContain('モードで許可した参考資料')
    await input($('[data-testid=live-question]'), '納期は？')
    await click($('[data-testid=ask-live]'))
    await settle()
    const text = $('[data-testid=live-answer]').textContent
    expect(text).toContain('資料「日程表」　抜粋は721文字目から')
    expect(text).toContain('「日程\n納期\t水曜」')
    expect($('[data-testid=live-answer] div p').style.whiteSpace).toBe('pre-wrap')
    expect(text).toContain('話者不明')
    expect(text).toContain('「木曜」')
  })
  it('shows verified live answers and quotes only in the question tab', async () => {
    const h = await live()
    const ask = vi.fn(async () => ({
      spent: 2,
      message: '確認済み',
      incomplete: true,
      answer: [{ text: '木曜です。', sources: [{ quote: '木曜にします', at: 100, speaker: 'unknown' as const }] }],
    }))
    h.env.controller.askLive = ask
    const tab = (value: string) => ion($('[data-testid=live-tabs]'), 'ionChange', { value })
    await tab('ask')
    await input($('[data-testid=live-question]'), 'いつ？')
    expect(ask).not.toHaveBeenCalled()
    await click($('[data-testid=ask-live]'))
    await settle()
    expect(ask).toHaveBeenCalledOnce()
    expect($('[data-testid=live-answer]').textContent).toContain('木曜です。')
    expect($('[data-testid=live-answer]').textContent).toContain('「木曜にします」')
    expect($('[data-testid=live-answer]').textContent).toContain('話者不明')
    expect(top().textContent).toContain('今回のAI利用 2回')
    expect(top().textContent).toContain('後からの訂正')
    await tab('transcript')
    await tab('ask')
    expect(top().textContent).not.toContain('木曜です。')
  })
  it('applies an explicit direction and clears it independently of the active tab', async () => {
    const h = await live()
    const apply = vi.fn((_id: string, guidance: string) => {
      h.controller.patchLive({ guidance })
      return true
    })
    h.env.controller.setGuidance = apply
    const tab = (value: string) => ion($('[data-testid=live-tabs]'), 'ionChange', { value })
    await tab('ask')
    await input($('[data-testid=guidance]'), '数字だけ指摘して')
    expect(apply).not.toHaveBeenCalled()
    await click($('[data-testid=apply-guidance]'))
    expect(apply).toHaveBeenCalledWith(h.controller.getState().live!.id, '数字だけ指摘して')
    await tab('transcript')
    await tab('ask')
    expect($('[data-testid=guidance]').getAttribute('value')).toBe('数字だけ指摘して')
    await click($('[data-testid=clear-guidance]'))
    expect(apply).toHaveBeenLastCalledWith(h.controller.getState().live!.id, '')
    expect(h.controller.getState().live?.guidance).toBeFalsy()
  })
  it('marks a slow start and keeps support actions disabled until live', async () => {
    const h = await live()
    h.controller.patchLive({ phase: 'starting', statusLine: '会話' })
    await settle()
    expect($('[data-testid="lens-status"]').textContent).toContain('開始中')
    expect($('[data-testid="lens-status"]').textContent).toContain('会話')
    expect(disabled($('[data-action="summary"]'))).toBe(true)
    expect(disabled($('[data-testid="quick-actions"] ion-chip'))).toBe(true)
    await click($('[data-testid="minimize"]'))
    expect($('[data-testid="live-banner"]').textContent).toContain('開始中')
    h.controller.patchLive({ phase: 'live' })
    await settle()
    expect($('[data-testid="live-banner"]').textContent).toContain('記録中')
  })

  it('explains how to resume translation after correcting the device clock', async () => {
    const h = await live()
    const statusLine = composeStatus(STATUS_TEXT.liveTranslationClock, '会話', 568)
    expect(statusLine).toContain('会話')
    h.controller.patchLive({ statusLine, translationClockWarning: true })
    await settle()
    expect(top().textContent).toContain('会話を一時停止してから再開')
    h.controller.patchLive({ statusLine, translationClockWarning: false })
    await settle()
    expect(top().textContent).not.toContain('会話を一時停止してから再開')
  })
  it('shows both sides and skipped speech on the translation tab', async () => {
    const h = await live()
    const pair = {
      id: 1,
      direction: 'x-ja' as const,
      source: 'Good morning.',
      translation: 'おはようございます。',
      at: Date.now(),
      note: '',
      state: 'done' as const,
    }
    h.controller.patchLive({
      translating: true,
      translations: [
        pair,
        {
          ...pair,
          id: 2,
          tabSession: 1,
          source: 'Next',
          translation: '',
          state: 'failed',
          note: '上限のため翻訳しません',
        },
      ],
    })
    await settle()
    await ion($('[data-testid=live-tabs]'), 'ionChange', { value: 'pairs' })
    const text = $('[data-testid=live-translations]').textContent
    const rows = document.querySelectorAll('[data-testid=live-translations] .turn')
    expect(rows[0]?.textContent).toContain('タブ・原文')
    expect(rows[1]?.textContent).not.toContain('タブ・原文')
    for (const part of [pair.source, pair.translation, '上限のため翻訳しません']) expect(text).toContain(part)
  })
  it('§64 displays code as inert text and never offers an incomplete copy', async () => {
    const h = await live()
    const code = '<img src="x">\n    x | y'
    const item = {
      id: 1,
      at: 0,
      kind: 'action' as const,
      label: '回答',
      text: '説明',
      code,
      quiet: false,
      trigger: '',
      streaming: true,
    }
    h.controller.patchLive({ cues: [item] })
    await settle()
    expect(document.querySelector('[data-testid=copy-code]')).toBeNull()
    h.controller.patchLive({ cues: [{ ...item, streaming: false }] })
    await settle()
    const block = $('[data-testid=cue-list] pre code')
    expect(block.textContent).toBe(code)
    expect(block.children).toHaveLength(0)
  })
  it('shows live-only plain portrait attribution or a failure note', async () => {
    const h = await live()
    const photoCredit = {
      file: 'Example.png',
      author: 'Example Studio',
      attribution: 'Credit',
      license: 'CC BY 4.0',
      terms: 'https://creativecommons.org/licenses/by/4.0/',
      source: 'https://commons.wikimedia.org/wiki/File:Example.png',
    }
    const base = {
      at: 0,
      kind: 'cue' as const,
      label: '名前',
      text: '著者',
      trigger: '例',
      quiet: false,
      streaming: false,
    }
    h.controller.patchLive({
      cues: [
        { ...base, id: 1, photoCredit },
        { ...base, id: 2, photoCredit: null },
      ],
    })
    await settle()
    const text = $('[data-testid="cue-list"]').textContent
    for (const part of [...Object.values(photoCredit), '縮小・白黒変換', '人物写真を取得できませんでした'])
      expect(text).toContain(part)
  })
  it('reflects controller state: status line, cues, quiet marker, transcript with partial', async () => {
    const h = await live()
    h.controller.patchLive({
      statusLine: STATUS_TEXT.llmError,
      statusSeverity: 'warn',
      cues: [
        {
          id: 1,
          at: 0,
          kind: 'cue',
          sources: [{ title: '資料', url: 'https://example.invalid/info' }],
          label: '回答',
          text: '12%です',
          trigger: '何%？',
          quiet: true,
          streaming: false,
        },
      ],
      transcript: [
        { id: 1, at: 0, speaker: 'other', text: '売上は何%？', final: true },
        { id: 2, at: 1, speaker: 'self', text: 'たしか', final: false },
      ],
    })
    await settle()
    const lens = $('[data-testid="lens-status"]')
    expect(lens.textContent).toContain(STATUS_TEXT.llmError)
    expect(lens.querySelector('.warn')).not.toBeNull()
    const cues = $('[data-testid="cue-list"]').textContent ?? ''
    expect(cues).toContain('［回答］')
    expect(cues).toContain('控えめ')
    expect(cues).toContain('https://example.invalid/info')
    expect($('[data-testid="cue-list"]').querySelector('a')).toBeNull()
    await ion($('[data-testid="live-tabs"]'), 'ionChange', { value: 'transcript' })
    const tr = $('[data-testid="live-transcript"]')
    expect(tr.textContent).toContain('売上は何%？')
    expect(tr.querySelector('.partial')?.textContent).toBe('たしか')
  })

  it('M3: shows the missing minutes warning even behind a higher error and lets the user save unchanged summary settings', async () => {
    const h = await live()
    const before = h.store.get().settings
    h.controller.patchLive({ statusLine: STATUS_TEXT.usageFailed, statusSeverity: 'error', minutesBlocked: true })
    await settle()
    expect($('[data-testid="lens-status"]').textContent).toContain(STATUS_TEXT.usageFailed)
    expect(top().textContent).toContain('このまま終了すると')
    await ion($('[data-testid="live-tabs"]'), 'ionChange', { value: 'minutes' })
    expect(top().textContent).not.toContain('数分話すと')
    await click($('[data-testid="minutes-settings"]'))
    expect(disabled($('[data-testid="use-save"]'))).toBe(false)
    expect(top().textContent).toContain('変更せずに保存')
    const summaryGeneration = h.store.summaryDestination()
    expect(summaryGeneration).toBeTruthy()
    await click($('[data-testid="use-save"]'))
    expect(h.store.get().settings).toEqual({ ...before, summaryGeneration })
    expect(h.store.get().settings).not.toBe(before)
    h.controller.patchLive({ minutesBlocked: false })
    await settle()
    expect(top().querySelector('[data-testid="minutes-settings"]')).toBeNull()
    expect(top().textContent).toContain('数分話すと')
  })

  it.each(['live', 'paused', 'interrupted'] as const)(
    'M3: %s Home shows suspended minutes and lets the user open summary settings',
    async (phase) => {
      const h = await live()
      await click($('[data-testid="minimize"]'))
      h.controller.patchLive({ phase, minutesBlocked: true, statusLine: STATUS_TEXT.saveFailed })
      await settle()
      expect(top().textContent).toContain('このまま終了すると')
      if (phase !== 'live') {
        h.overlays.confirmAnswers.push(false)
        await click($('[data-testid="resume-end"]'))
        expect(h.overlays.confirmMessages.at(-1)).toContain('残りの議事録は作成されません')
        expect(h.controller.getState().live).not.toBeNull()
      }
      await click($('[data-testid="minutes-settings"]'))
      expect(disabled($('[data-testid="use-save"]'))).toBe(false)
      expect(top().textContent).toContain('変更せずに保存')
    },
  )

  it('M3: a replay failing during the phone End confirmation cannot skip the warning', async () => {
    const h = await live()
    const messages: string[] = []
    h.overlays.confirm = async ({ message }) => {
      messages.push(message)
      if (messages.length !== 1) return false
      h.controller.patchLive({ minutesBlocked: true })
      return true
    }
    await click($('[data-testid="end"]'))
    expect(messages).toHaveLength(2)
    expect(messages[1]).toContain('残りの議事録は作成されません')
    expect(h.controller.getState().live).not.toBeNull()
    h.overlays.confirm = async () => true
    await click($('[data-testid="end"]'))
    expect(h.controller.getState().live).toBeNull()
  })

  it('M9: End on the phone rechecks a newly limited job and lets the user cancel', async () => {
    const h = await live()
    const prompts: string[] = []
    h.overlays.confirm = async ({ message }) => {
      prompts.push(message)
      if (prompts.length > 1) return false
      h.controller.patchLive({ endMinutesLimited: true })
      return true
    }
    await click($('[data-testid="end"]'))
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('直近3,000字')
    expect(prompts[1]).toContain('文字起こし')
    expect(h.controller.getState().live).not.toBeNull()
  })

  it('a confirmation left open on the phone never ends a replacement session', async () => {
    const h = await live()
    h.overlays.confirm = async () => {
      h.controller.patchLive({ id: 'later' })
      return true
    }
    await click($('[data-testid="end"]'))
    expect(h.controller.getState().live?.id).toBe('later')
  })

  it('cue state control, quick actions and summary call the controller', async () => {
    const h = await live()
    await ion($('[data-testid="cue-state"]'), 'ionChange', { value: 'paused' })
    expect(h.controller.getState().live?.cueState).toBe('paused')
    expect(top().textContent).toContain('あと10分で再開')
    await click($('[data-action="qa-answer"]'))
    await click($('[data-action="summary"]'))
    expect(h.controller.calls.map((c) => c.name)).toEqual(
      expect.arrayContaining(['setCueState', 'runQuickAction', 'runSummary']),
    )
    expect($('[data-testid="cue-list"]').textContent).toContain('［要約］')
  })

  it('no-audio warning and mic failure alert with fix (once per failure)', async () => {
    const h = await live()
    h.controller.patchLive({ noAudio: true })
    await settle()
    expect($('[data-testid="no-audio"]').textContent).toContain('音声が届いていません')
    h.overlays.askAnswers.push('switch')
    h.controller.patchLive({
      micError: { message: 'グラスのマイクを開けません。', fix: 'グラスの接続を確認してください。' },
    })
    await settle()
    expect(h.overlays.asks).toEqual(['マイクを使えません'])
    expect(h.store.get().settings.mic).toBe('phone')
    expect(h.controller.calls.some((c) => c.name === 'setMic' && c.args[0] === 'phone')).toBe(true)
  })

  it.each([
    ['paused', 'glasses', 'グラス'],
    ['interrupted', 'phone', 'スマホ'],
  ] as const)(
    'identifies the possibly open mic in the %s view and Home, even after changing settings',
    async (phase, mic, label) => {
      const h = await live()
      const ask = vi.spyOn(h.overlays, 'ask')
      h.controller.setState({ micCloseSource: mic })
      h.controller.patchLive({
        phase,
        mic,
        micError: { message: 'マイクを閉じられません', fix: 'もう一度お試しください' },
      })
      await settle()
      const prompt = ask.mock.calls.at(-1)?.[0]
      const source = `${label}のマイク`
      expect(prompt?.message).toContain(source)
      expect(prompt?.buttons.map((b) => b.value)).toEqual(['cancel', 'retry'])
      expect(top().querySelector('[data-testid="mic-close-error"]')?.textContent).toContain(source)
      await click($('[data-testid="minimize"]'))
      const choice = mic === 'glasses' ? 'phone' : 'glasses'
      await ion($('[data-testid="mic-segment"]'), 'ionChange', { value: choice })
      expect(h.store.get().settings.mic).toBe(choice)
      expect(top().querySelector('[data-testid="mic-close-error"]')?.textContent).toContain(source)
      await click($('[data-testid="mic-close-retry"]'))
      expect(h.controller.calls.at(-1)?.name).toBe('retryMic')
      expect(h.controller.getState().live?.phase).toBe(phase)
      expect(top().querySelector('[data-testid="mic-close-error"]')).toBeNull()
    },
  )

  it.each(['resume', 'different session'])(
    'a delayed close-only alert cannot restart capture after %s',
    async (action) => {
      const h = await live()
      let respond!: (answer: string) => void
      h.overlays.ask = () =>
        new Promise<string>((resolve) => {
          respond = resolve
        })
      h.controller.setState({ micCloseSource: 'glasses' })
      h.controller.patchLive({ phase: 'paused', micError: { message: 'マイクを閉じられません', fix: '再試行' } })
      await settle()
      const close = $('[data-testid="mic-close-retry"]')
      h.controller.patchLive(action === 'resume' ? { phase: 'live' } : { id: 'new' })
      if (action === 'resume') close.click()
      respond('retry')
      await settle()
      expect(h.controller.calls.some((c) => c.name === 'retryMic')).toBe(false)
    },
  )

  it.each(['retry', 'switch'])('a stale mic dialog cannot %s after the failure cleared', async (answer) => {
    const h = await live()
    let respond!: (answer: string) => void
    h.overlays.ask = () =>
      new Promise<string>((resolve) => {
        respond = resolve
      })
    h.controller.patchLive({ micError: { message: 'マイクを開けません', fix: '再試行' } })
    await settle()
    h.controller.patchLive({ micError: null })
    respond(answer)
    await settle()
    expect(h.controller.calls.filter((c) => c.name === 'retryMic' || c.name === 'setMic')).toEqual([])
  })

  it('mic change in 設定 > 音声認識 mid-session switches the live mic; failure shows a toast', async () => {
    const h = await live()
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-stt"]'))
    await ion($('[data-testid="mic-segment"]'), 'ionChange', { value: 'phone' })
    expect(h.store.get().settings.mic).toBe('phone')
    expect(h.controller.calls.some((c) => c.name === 'setMic' && c.args[0] === 'phone')).toBe(true)
    expect(h.controller.getState().live?.mic).toBe('phone')
    h.controller.setMic = async () => {
      throw new Error('マイクを切り替えられません\n    at x (file.ts:1)')
    }
    await ion($('[data-testid="mic-segment"]'), 'ionChange', { value: 'glasses' })
    expect(h.overlays.toasts.at(-1)).toEqual({ message: 'マイクを切り替えられません', tone: 'danger' })
  })

  it.each(['live', 'paused', 'interrupted'] as const)(
    'keeps the save warning in the %s view and on Home alongside other errors',
    async (phase) => {
      const h = await live()
      h.controller.patchLive({
        phase,
        saveFailed: true,
        minutesBlocked: true,
        statusLine: phase === 'live' ? STATUS_TEXT.sttGaveUp : STATUS_TEXT.micCloseError,
        statusSeverity: 'error',
      })
      await settle()
      expect.soft(top().textContent).toContain('未保存の内容')
      expect.soft(top().textContent).toContain('このまま終了すると')
      await click($('[data-testid="minimize"]'))
      expect(top().textContent).toContain('会話の保存に失敗')
      expect(top().textContent).toContain('未保存の内容')
      expect(top().textContent).toContain('このまま終了すると')
      h.controller.patchLive({ saveFailed: false })
      await settle()
      expect(top().textContent).not.toContain('会話の保存に失敗')
      expect(top().textContent).toContain('このまま終了すると')
    },
  )

  it('pause → Home shows the paused card; 再開 resumes; minimize shows a live banner', async () => {
    const h = await live()
    await click($('[data-testid="pause-toggle"]'))
    expect(h.controller.getState().live?.phase).toBe('paused')
    await click($('[data-testid="minimize"]'))
    expect($('[data-testid="resume-card"]').textContent).toContain('一時停止中')
    await click($('[data-testid="resume"]'))
    expect(h.controller.getState().live?.phase).toBe('live')
    await click($('[data-testid="minimize"]'))
    expect($('[data-testid="live-banner"]').textContent).toContain('会話')
    await click($('[data-testid="live-banner"]'))
    expect(top().querySelector('[data-testid="lens-status"]')).not.toBeNull()
  })

  it('interrupted session (recovered) offers 再開 / 終了 on Home', async () => {
    const h = await live()
    h.controller.patchLive({ phase: 'interrupted' })
    await click($('[data-testid="minimize"]'))
    expect($('[data-testid="resume-card"]').textContent).toContain('中断されたセッション')
    await click($('[data-testid="resume-end"]'))
    expect(h.overlays.confirms.at(-1)).toBe('セッションを終了しますか')
    expect(h.controller.getState().live).toBeNull()
  })

  it('keeps known omissions visible after a retry and alongside a minutes warning on Home', async () => {
    const h = await live()
    h.controller.tick()
    h.controller.patchLive({ phase: 'paused', saveIncomplete: true, saveFailed: true, minutesBlocked: true })
    await settle()
    expect(top().textContent).toContain('未保存の内容')
    expect(top().textContent).toContain('会話の一部を保存できませんでした')
    h.controller.patchLive({ saveFailed: false })
    await settle()
    expect(top().textContent).not.toContain('未保存の内容')
    expect(top().textContent).toContain('会話の一部を保存できませんでした')
    await click($('[data-testid="minimize"]'))
    expect(top().textContent).toContain('会話の一部を保存できませんでした')
    await click($('[data-testid="resume-end"]'))
    const message = h.overlays.confirmMessages.at(-1)
    expect(message).toContain('会話の一部を保存できませんでした')
    expect(message).toContain('残りの議事録は作成されません')
    expect(message).not.toContain('文字起こしと作成済みの議事録は会話タブに保存されます')
    await vi.waitFor(() =>
      expect(h.overlays.toasts.at(-1)).toEqual({
        message: '会話を保存しましたが、一部の記録が抜けています',
        tone: 'medium',
      }),
    )
  })

  it('rechecks a new omission during confirmation without promising a full transcript', async () => {
    const h = await live()
    h.controller.patchLive({ endMinutesLimited: true })
    const messages: string[] = []
    h.overlays.confirm = async ({ message }) => {
      messages.push(message)
      if (messages.length > 1) return false
      h.controller.patchLive({ saveIncomplete: true })
      return true
    }
    await click($('[data-testid="end"]'))
    expect(messages).toHaveLength(2)
    expect(messages[1]).toContain('会話の一部を保存できませんでした')
    expect(messages[1]).toContain('直近3,000字')
    expect(messages[1]).not.toContain('文字起こしで確認できます')
    expect(h.controller.getState().live).not.toBeNull()
  })

  it('reports loss that first occurred after phone confirmation even if the list fails to load', async () => {
    const h = await live()
    const end = h.controller.end.bind(h.controller)
    h.controller.end = async () => {
      h.controller.patchLive({ saveIncomplete: true })
      return end()
    }
    vi.spyOn(h.db.sessions, 'orderBy').mockImplementationOnce(() => {
      throw new Error('list failed')
    })
    await click($('[data-testid="end"]'))
    await vi.waitFor(() =>
      expect(h.overlays.toasts.at(-1)).toEqual({
        message: '会話を保存しましたが、一部の記録が抜けています',
        tone: 'medium',
      }),
    )
  })

  it('a successful End still reports a saved session when the following list read fails', async () => {
    const h = await live()
    h.controller.tick()
    await settle()
    vi.spyOn(h.db.sessions, 'orderBy').mockImplementationOnce(() => {
      throw new Error('private list details')
    })
    await click($('[data-testid=end]'))
    await vi.waitFor(() => expect(h.overlays.toasts.at(-1)?.message).toBe('保存しました'))
    expect(await listSessions(h.db)).toHaveLength(1)
    h.env.nav.selectTab('sessions')
    await settle()
    expect($('[role=alert]').textContent).toContain('会話の一覧を読み込めませんでした。')
    await click($('[data-testid=sessions-retry]'))
    await vi.waitFor(() => expect($('[data-session]')).toBeTruthy())
  })

  it('I-147 the demo does not invent a price for a scripted answer', async () => {
    const h = await live()
    for (let i = 0; i < 3; i++) h.controller.tick()
    expect(h.controller.getState().live).toMatchObject({ llmCalls: 1, costUsd: null })
  })

  it('end needs confirm, saves the session and it appears in 会話 with detail + delete', async () => {
    const h = await live()
    h.controller.tick()
    h.controller.tick()
    h.controller.tick()
    await settle()
    h.overlays.confirmAnswers.push(false)
    await click($('[data-testid="end"]'))
    expect(h.controller.getState().live).not.toBeNull()
    await click($('[data-testid="end"]'))
    await settle()
    expect(h.controller.getState().live).toBeNull()
    await vi.waitFor(() => expect(h.overlays.toasts.at(-1)?.message).toBe('保存しました'))
    const rows = await listSessions(h.db)
    expect(rows).toHaveLength(1)

    h.env.nav.selectTab('sessions')
    await settle()
    expect($('[data-group="会話"]')).toBeTruthy()
    await vi.waitFor(() => expect($('[data-session]')).toBeTruthy())
    await click($('[data-session]'))
    await settle()
    const tr = $('[data-testid="detail-transcript"]').textContent ?? ''
    expect(tr).toContain('相手')
    expect(tr).toContain('来週のレビュー')
    h.overlays.confirmAnswers.push(false)
    await click($('[data-testid="delete-session"]'))
    expect(h.overlays.confirmMessages.at(-1)).toContain('議事録')
    expect(await listSessions(h.db)).toHaveLength(1)
    await click($('[data-testid="delete-session"]'))
    expect(await listSessions(h.db)).toHaveLength(0)
    await vi.waitFor(() => expect($('[data-testid="sessions-empty"]')).toBeTruthy())
  })
})

describe('session export (SPEC §11, Q14)', () => {
  async function savedConversation(
    gaps: { from: number; to: number }[] = [],
    extra: SegmentRow[] = [],
    minutes = false,
  ) {
    const h = await harness()
    await createSession(h.db, {
      id: 's1',
      modeId: 'conversation',
      modeName: '会話',
      startedAt: 1000,
      endedAt: null,
      lastActiveAt: 1000,
      state: {
        cueState: 'on',
        cuePausedUntil: null,
        summary: '',
        summarizedThrough: 0,
        recordingDesired: false,
        lastRecapAt: null,
        prepNote: '',
      },
      gaps,
      llmCalls: 0,
      costUsd: 0,
    })
    await appendSegments(h.db, [{ sessionId: 's1', at: 1100, text: 'こんにちは', speaker: 'other' }, ...extra], 1100)
    if (minutes)
      await appendMinutesIfSaved(h.db, [
        { sessionId: 's1', at: 1200, kind: 'topic', text: '週末の予定', answer: '' },
        { sessionId: 's1', at: 1300, kind: 'qa', text: '何時に集合？', answer: '' },
      ])
    await finalizeSession(h.db, 's1', 2000)
    await h.store.refreshSessions()
    h.env.nav.selectTab('sessions')
    await settle()
    return h
  }
  it('§76 refreshes candidate dates on return in a different zone on the same day', async () => {
    const h = await savedConversation([], [], true)
    const original = process.env.TZ
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-07T09:00:00Z'))
    try {
      process.env.TZ = 'Asia/Tokyo'
      const at = Date.parse('2026-10-31T16:00:00Z')
      await h.db.sessions.update('s1', { startedAt: at, endedAt: at + 2000 })
      h.env.nav.selectTab('home')
      await settle()
      await click($('[data-testid=weekly-review]'))
      await vi.waitFor(() => expect(top().textContent).toContain('週末の予定'))
      window.dispatchEvent(new Event('pagehide'))
      process.env.TZ = 'UTC'
      window.dispatchEvent(new Event('pageshow'))
      await vi.waitFor(() => {
        expect(top().textContent).toContain('会話0件')
        expect(top().textContent).toContain('その他の未完了')
        expect(top().textContent).not.toContain('週末の予定')
      })
    } finally {
      now.mockRestore()
      if (original === undefined) delete process.env.TZ
      else process.env.TZ = original
    }
  })
  it('§76 shows current overdue tasks separately and never duplicates a promoted weekly suggestion', async () => {
    const h = await savedConversation()
    const now = Date.now()
    await h.db.sessions.update('s1', { startedAt: now - 2000, endedAt: now - 500 })
    await h.db.minutes.add({ sessionId: 's1', at: now - 1500, kind: 'todo', text: '資料を渡す', answer: '' })
    await h.db.minutes.add({ sessionId: 's1', at: now - 1400, kind: 'topic', text: '今月の展示会', answer: '' })
    await h.db.minutes.add({
      sessionId: 's1',
      at: now - 1300,
      kind: 'todo',
      status: 'dismissed',
      text: '除外済みの候補',
      answer: '',
    })
    const base = { createdAt: now, category: '仕事' as const, revision: 0, urgent: false, status: 'open' as const }
    await h.db.tasks.bulkAdd([
      { ...base, id: 'late', title: '見積書を確認', due: '2000-01-01' },
      { ...base, id: 'today', title: '会場を予約', due: storage.localDay(now) },
      { ...base, id: 'done', title: '対応済みの用件', due: '2000-01-01', status: 'done' },
    ])
    const row = await h.db.sessions.get('s1')
    await h.db.sessions.add({ ...row!, id: 'empty', title: '録音できなかった会議' })
    const generate = vi.fn(async () => ({ message: '確認', spent: 0 }))
    h.env.controller.generateRecap = generate
    h.env.nav.selectTab('home')
    await settle()
    await click($('[data-testid=weekly-review]'))
    await vi.waitFor(() => expect($('[data-testid=weekly-overdue]').textContent).toContain('見積書を確認'))
    expect($('[data-testid=weekly-overdue]').textContent).not.toContain('会場を予約')
    await vi.waitFor(() => expect(top().textContent).toContain('録音できなかった会議'))
    expect(top().textContent).toContain('今月の展示会')
    expect(top().textContent).not.toContain('除外済みの候補')
    expect(top().textContent).not.toContain('対応済みの用件')
    expect(top().textContent).toContain('会場を予約')
    await click($('[data-action=promote]'))
    await vi.waitFor(() => expect(top().querySelector('[data-action=promote]')).toBeNull())
    expect(top().textContent?.split('資料を渡す')).toHaveLength(2)
    await click($('[data-testid=weekly-overdue] [data-action=done]'))
    await vi.waitFor(() => expect(top().textContent).not.toContain('見積書を確認'))
    expect(generate).not.toHaveBeenCalled()
  })
  it('§76 rolls the seven local dates and overdue boundary forward on return across New Year', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date(2026, 11, 31, 23, 59))
      const h = await savedConversation()
      const start = new Date(2026, 11, 25).getTime()
      await h.db.sessions.update('s1', { startedAt: start, endedAt: start + 2500 })
      await h.db.minutes.add({ sessionId: 's1', at: start + 1100, kind: 'todo', text: '期間の初日の候補', answer: '' })
      await h.db.tasks.add({
        id: 'd',
        createdAt: start,
        title: '年末の締切',
        category: '仕事',
        due: '2026-12-31',
        revision: 0,
        urgent: false,
        status: 'open',
      })
      h.env.nav.selectTab('home')
      await settle()
      await click($('[data-testid=weekly-review]'))
      await vi.waitFor(() => expect(top().textContent).toContain('期間の初日の候補'))
      expect(top().querySelector('[data-testid=weekly-overdue]')?.textContent ?? '').not.toContain('年末の締切')
      window.dispatchEvent(new Event('pagehide'))
      vi.setSystemTime(new Date(2027, 0, 1, 0, 1))
      window.dispatchEvent(new Event('pageshow'))
      await vi.waitFor(() => expect($('[data-testid=weekly-overdue]').textContent).toContain('年末の締切'))
      expect(top().textContent).not.toContain('期間の初日の候補')
    } finally {
      vi.useRealTimers()
    }
  })
  it.each(['edit', 'delete'] as const)('§76 removes visible weekly evidence after %s', async (op) => {
    const h = await savedConversation()
    const now = Date.now()
    await h.db.sessions.update('s1', { startedAt: now - 3000, endedAt: now - 1000 })
    const id = (await h.db.segments.toArray())[0]!.id!
    const generate = vi.fn(async () => ({
      message: '作成しました。',
      spent: 2,
      ok: true,
      weekly: {
        at: now,
        points: [{ kind: 'key' as const, text: '挨拶の練習', sources: [{ id, start: 0, quote: 'こんにちは' }] }],
        uncited: [],
      },
    }))
    h.env.controller.generateRecap = generate
    h.env.nav.selectTab('home')
    await settle()
    await click($('[data-testid=weekly-review]'))
    await vi.waitFor(() => expect($('[data-testid=weekly-generate]')).toBeTruthy())
    expect(generate).not.toHaveBeenCalled()
    await click($('[data-testid=weekly-generate]'))
    await vi.waitFor(() => expect(top().textContent).toContain('挨拶の練習'))
    if (op === 'delete') await storage.deleteSession(h.db, 's1')
    else
      expect(await storage.saveTranscript(h.db, 's1', 0, [], [{ id, editedText: 'こんばんは' }], () => true)).toBe(
        'saved',
      )
    await vi.waitFor(() => expect(top().textContent).not.toContain('挨拶の練習'))
    expect(top().textContent).not.toContain('こんにちは')
    expect(generate).toHaveBeenCalledOnce()
  })
  it('organizes two modes locally, clears selection on filtering and retains conversations after folder deletion', async () => {
    const h = await savedConversation()
    const original = await h.db.sessions.get('s1')
    if (!original) throw new Error()
    await h.db.sessions.add({ ...original, id: 's2', modeId: 'lecture', title: '勉強会' })
    await h.store.refreshSessions()
    await settle()
    const button = (name: string) => click($(`[data-testid=folder-${name}]`))
    const name = async (text: string) => {
      await input($('[data-testid=folder-name]'), text)
      await button('save')
    }
    const pick = (id: string) => ion($(`[data-pick=${id}]`), 'ionChange', { checked: true })
    await button('new')
    await name('予定')
    await vi.waitFor(() => expect(h.store.get().folders).toHaveLength(1))
    const folder = h.store.get().folders[0]
    if (!folder) throw new Error()
    await button('select')
    await pick('s1')
    await input($('[data-testid=session-search]'), '勉強')
    expect($('[data-testid=folder-move]').textContent).toContain('0件')
    await input($('[data-testid=session-search]'), '')
    await pick('s1')
    await chooseMode('[data-filter=conversation]')
    expect($('[data-testid=folder-move]').textContent).toContain('0件')
    await chooseMode('[data-testid=all-modes]')
    await pick('s1')
    await ion($('[data-testid=folder-filter]'), 'ionChange', { value: 'none' })
    expect($('[data-testid=folder-move]').textContent).toContain('0件')
    await ion($('[data-testid=folder-filter]'), 'ionChange', { value: 'all' })
    await pick('s1')
    await pick('s2')
    h.overlays.chooseAnswers.push(folder.id)
    await button('move')
    await vi.waitFor(() => expect(h.store.get().sessions?.map((s) => s.folderId)).toEqual([folder.id, folder.id]))
    await ion($('[data-testid=folder-filter]'), 'ionChange', { value: 'none' })
    expect(top().querySelectorAll('[data-session]')).toHaveLength(0)
    await ion($('[data-testid=folder-filter]'), 'ionChange', { value: folder.id })
    expect(top().querySelectorAll('[data-session]')).toHaveLength(2)
    await button('select')
    await pick('s1')
    h.overlays.chooseAnswers.push('none')
    const choose = vi.spyOn(h.overlays, 'choose')
    await button('move')
    expect(choose.mock.calls[0]?.[0].options).toEqual([{ value: 'none', text: '未分類' }])
    await vi.waitFor(() => expect(top().querySelectorAll('[data-session]')).toHaveLength(1))
    expect(await h.db.sessions.get('s1')).toEqual(original)
    await ion($('[data-testid=folder-filter]'), 'ionChange', { value: 'all' })
    await button('select')
    await pick('s1')
    await pick('s2')
    h.overlays.chooseAnswers.push(folder.id)
    // The previous move also reported one row. Wait for this move to release the folder controls.
    const notices = h.overlays.toasts.length
    await button('move')
    await vi.waitFor(() => expect(h.overlays.toasts[notices]?.message).toBe('1件を移動しました'))
    await ion($('[data-testid=folder-filter]'), 'ionChange', { value: folder.id })
    await button('rename')
    await name('相談')
    await vi.waitFor(() => expect(h.store.get().folders[0]?.name).toBe('相談'))
    h.overlays.confirmAnswers.push(false, true)
    await button('delete')
    expect(await h.db.folders.count()).toBe(1)
    await button('delete')
    await vi.waitFor(() => expect(h.store.get().folders).toHaveLength(0))
    expect(await h.db.sessions.get('s1')).toEqual(original)
    expect((await h.db.sessions.get('s2'))?.title).toBe('勉強会')
    expect(await h.db.segments.count()).toBeGreaterThan(0)
  })
  it('drops only hidden picks when a mode rename changes search results', async () => {
    const h = await savedConversation()
    await h.env.store.changeFolder({ type: 'save', before: null, name: '予定' })
    const m = { ...newCustomMode('custom', 90), name: '港町' }
    await h.store.saveMode(m)
    const original = await h.db.sessions.get('s1')
    if (!original) throw new Error()
    await h.db.sessions.add({ ...original, id: 's2', title: '港町' })
    await h.db.sessions.update('s1', { modeId: m.id, modeName: '旧名' })
    await h.store.refreshSessions()
    await settle()
    await input($('[data-testid=session-search]'), '港町')
    await click($('[data-testid=folder-select]'))
    for (const id of ['s1', 's2']) await ion($(`[data-pick=${id}]`), 'ionChange', { checked: true })
    expect($('[data-testid=folder-move]').textContent).toContain('2件')
    await h.store.saveMode({ ...m, name: '別件' })
    await settle()
    expect($('[data-testid=folder-move]').textContent).toContain('1件')
    expect(top().querySelector('[data-pick=s1]')).toBeNull()
  })
  it('creates folders before any recordings and blocks expired screens', async () => {
    const h = await harness()
    h.env.nav.selectTab('sessions')
    await vi.waitFor(() => expect($('[data-testid=folder-new]')).toBeTruthy())
    await click($('[data-testid=folder-new]'))
    expect(top().textContent).not.toContain('制御文字')
    await input($('[data-testid=folder-name]'), 'すべて')
    expect(top().textContent).toContain('制御文字')
    await input($('[data-testid=folder-name]'), '予定')
    await click($('[data-testid=folder-save]'))
    await vi.waitFor(() => expect(h.store.get().folders).toHaveLength(1))
    await expect(
      h.store.forScreens(() => false).changeFolder({ type: 'save', before: null, name: '古い' }),
    ).rejects.toThrow()
    expect(await h.db.folders.count()).toBe(1)
  })
  it('keeps the folder draft after write failure and suppresses storage details', async () => {
    const h = await savedConversation()
    await click($('[data-testid=folder-new]'))
    await input($('[data-testid=folder-name]'), '予定')
    vi.spyOn(h.db.folders, 'add').mockRejectedValueOnce(new Error('private'))
    await click($('[data-testid=folder-save]'))
    await vi.waitFor(() => expect(h.overlays.toasts.at(-1)?.message).toContain('保存できません'))
    expect(h.overlays.toasts.at(-1)?.message).not.toContain('private')
    expect(($('[data-testid=folder-name]') as HTMLInputElement).value).toBe('予定')
    await click($('[data-testid=folder-save]'))
    await vi.waitFor(() => expect(h.store.get().folders).toHaveLength(1))
  })
  it('keeps a visible renamed conversation checked and moves it with the updated title', async () => {
    const h = await savedConversation()
    await h.env.store.changeFolder({ type: 'save', before: null, name: '予定' })
    const folder = h.store.get().folders[0]
    if (!folder) throw new Error()
    await settle()
    await click($('[data-testid=folder-select]'))
    await ion($('[data-pick=s1]'), 'ionChange', { checked: true })
    await h.store.renameSession('s1', undefined, '港町')
    await settle()
    expect($('[data-testid=folder-move]').textContent).toContain('1件')
    h.overlays.chooseAnswers.push(folder.id)
    await click($('[data-testid=folder-move]'))
    await vi.waitFor(() => expect(h.store.get().sessions?.[0]).toMatchObject({ folderId: folder.id, title: '港町' }))
  })
  it('invalidates a selected conversation renamed while the move sheet is open', async () => {
    const h = await savedConversation()
    await h.env.store.changeFolder({ type: 'save', before: null, name: '予定' })
    const id = h.store.get().folders[0]?.id
    if (!id) throw new Error()
    await h.store.renameSession('s1', undefined, '港町')
    await settle()
    await input($('[data-testid=session-search]'), '港町')
    await click($('[data-testid=folder-select]'))
    await ion($('[data-pick=s1]'), 'ionChange', { checked: true })
    let resolve!: (value: string) => void
    vi.spyOn(h.overlays, 'choose').mockReturnValueOnce(
      new Promise((r) => {
        resolve = r
      }),
    )
    await click($('[data-testid=folder-move]'))
    await h.store.renameSession('s1', '港町', '別件')
    await settle()
    expect($('[data-testid=folder-move]').textContent).toContain('0件')
    resolve(id)
    await settle()
    expect((await h.db.sessions.get('s1'))?.folderId).toBeUndefined()
    expect(h.overlays.toasts.at(-1)?.message).toContain('変更されました')
  })
  it('§75 previews all folder members despite text filtering and generates only on explicit update', async () => {
    const h = await savedConversation()
    const generate = vi.fn(async () => ({ message: '概要を更新しました。', spent: 5, ok: true }))
    h.env.controller.generateRecap = generate
    const row = await h.db.sessions.get('s1')
    if (!row) throw new Error()
    await h.db.folders.add({ id: 'f', name: '予定', key: '予定' })
    await h.db.sessions.bulkPut([
      { ...row, folderId: 'f', title: '予定Ａ' },
      {
        ...row,
        folderId: 'f',
        id: 's2',
        startedAt: 3000,
        endedAt: 4000,
        title: '予定Ｂ',
        gaps: [{ from: 3200, to: 3700 }],
        saveIncomplete: true,
      },
      { ...row, id: 'outside', title: '対象外' },
    ])
    const sourceId = await h.db.segments.add({ sessionId: 's2', at: 3100, text: '来週の予定', speaker: 'self' })
    await h.store.refreshSessions()
    await settle()
    expect(top().querySelector('[data-testid=folder-overview]')).toBeNull()
    await ion($('[data-testid=folder-filter]'), 'ionChange', { value: 'f' })
    await input($('[data-testid=session-search]'), '予定Ａ')
    expect(top().querySelectorAll('[data-session]')).toHaveLength(1)
    await click($('[data-testid=folder-overview]'))
    await vi.waitFor(() => expect(top().textContent).toContain('最大5回'))
    expect(top().textContent).toContain('会話2件')
    expect(top().textContent).not.toContain('対象外')
    const warning = $('[data-testid=overview-gap]').textContent
    expect(warning).toContain('予定Ｂ')
    expect(warning).not.toContain('予定Ａ')
    expect(warning).toContain('保存に欠落')
    expect(warning).toContain(new Date(3200).toLocaleString('ja-JP'))
    expect(generate).not.toHaveBeenCalled()
    await h.db.segments.update(sourceId!, { text: 'あ'.repeat(6001) })
    await vi.waitFor(() => expect($('[data-testid=overview-invalid]').textContent).toContain('予定Ｂ'))
    expect(top().querySelector('[data-testid=overview-update]')).toBeNull()
    await h.db.segments.update(sourceId!, { text: '来週の予定' })
    await vi.waitFor(() => expect(top().textContent).toContain('最大5回'))
    await click($('[data-testid=overview-update]'))
    expect(generate).toHaveBeenCalledOnce()
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({
        folderId: 'f',
        members: [
          { id: 's1', revision: 0 },
          { id: 's2', revision: 0 },
        ],
      }),
      expect.anything(),
      expect.any(Function),
    )
    await h.db.overviews.add({
      folderId: 'f',
      generation: 'new',
      at: 5000,
      uncited: [{ sessionId: 's1', from: 1000, to: 2000 }],
      points: [{ kind: 'decision', text: '次回', sources: [{ id: sourceId!, start: 0, quote: '来週' }] }],
    })
    await vi.waitFor(() => expect(top().textContent).toContain('引用がない区間'))
    expect(top().textContent).toContain('予定Ａ')
    await click($('[data-testid=overview-source]'))
    await vi.waitFor(() => expect($('[data-testid=mark-row]').textContent).toContain('来週の予定'))
  })
  it('derives deleted mode labels and suffixes before filtering by folder', async () => {
    const h = await savedConversation()
    const row = await h.db.sessions.get('s1')
    if (!row) throw new Error()
    await h.db.folders.add({ id: 'f', name: '予定', key: '予定' })
    await h.db.sessions.bulkPut([
      { ...row, modeId: 'gone', modeName: '旧名', folderId: 'f' },
      { ...row, id: 's2', modeId: 'gone', modeName: '新名', startedAt: 1500 },
      { ...row, id: 's3', modeId: 'another', modeName: '新名', startedAt: 1600 },
    ])
    await h.store.refreshSessions()
    await settle()
    await ion($('[data-testid=folder-filter]'), 'ionChange', { value: 'f' })
    await input($('[data-testid=session-search]'), '新名')
    expect($('[data-group]').getAttribute('data-group')).toBe('新名（2）')
    expect(top().querySelectorAll('[data-session]')).toHaveLength(1)
  })
  it('§119 shows saved notes only in the conversation and excludes them from both exports', async () => {
    const h = await savedConversation()
    const note = 'private reminder'
    await h.db.sessions.update('s1', { ringNotes: [note] })
    await h.store.refreshSessions()
    await settle()
    expect(top().textContent).not.toContain(note)
    await click($('[data-session]'))
    await vi.waitFor(() => expect(top().textContent).toContain(note))
    const s = await h.db.sessions.get('s1')
    expect(sessionText(s!, [], [], [], true)).not.toContain(note)
    expect(JSON.stringify(sessionDocument(s!, [], [], [], true))).not.toContain(note)
  })
  it.each([
    'accept',
    'cancel',
    'leave',
    'change',
    'delete',
    'expire',
    'repeat',
    'replace',
    'during',
    'unset',
    'stop',
    'invalid',
  ] as const)('§133 confirm memory %s', async (mode) => {
    const h = await openDetail([], [], true)
    const site = 'https://assistant.invalid'
    vi.stubGlobal('origin', 'https://app.invalid')
    const previous = AGENT_ORIGINS.hermes
    AGENT_ORIGINS.hermes = new Set([site])
    const send = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(
        async () =>
          new Response(
            'data: {"choices":[{"index":0,"delta":{"content":"受信した内容"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            { headers: { 'Content-Type': 'text/event-stream' } },
          ),
      )
    const now = vi.spyOn(performance, 'now')
    try {
      const id = crypto.randomUUID()
      await h.store.update((s) => ({
        ...s,
        agents: [
          {
            id,
            kind: 'hermes',
            label: '確認用',
            model: '',
            endpoint: { baseUrl: site + '/v1', keyOrigin: site, apiKey: 'synthetic-test-key' },
          },
        ],
        defaultAgentId: id,
      }))
      await h.db.recaps.add({
        sessionId: 's1',
        generation: 'gen',
        revision: 0,
        style: '簡潔',
        at: 1,
        template: { name: '個人用', id: 'template', version: 1 },
        count: 1,
        points: Array.from({ length: mode === 'accept' ? 32 : 1 }, () => ({
          kind: 'overview' as const,
          text: mode === 'invalid' ? '項目\u202E' : '共有したい内容' + '項'.repeat(480),
          sources: [{ id: 1, start: 0, quote: '引用文' }],
        })),
      })
      await vi.waitFor(() => expect($('[data-testid=review-memory]')).toBeTruthy())
      now.mockReturnValue(100)
      await click($('[data-testid=review-memory]'))
      if (mode === 'invalid') {
        expect(top().textContent).toContain('共有できない文字')
        expect(send).not.toHaveBeenCalled()
        return
      }
      const preview = $('[data-testid=memory-payload]').textContent
      if (mode === 'expire') now.mockReturnValue(60100)
      const accept = $('[data-testid=send-memory]')
      const card = accept.closest('ion-card')!
      expect(card.textContent).toContain(site)
      expect(card.textContent).toContain('共有したい内容')
      expect(card.textContent).not.toContain('引用文')
      expect(send).not.toHaveBeenCalled()
      if (mode === 'cancel') await click(byText('送らない', 'ion-button'))
      if (mode === 'leave') h.env.nav.selectTab('settings')
      if (mode === 'change') await h.store.update((s) => ({ ...s, defaultAgentId: null }))
      if (mode === 'delete') await h.db.recaps.delete('s1')
      if (mode === 'replace') await h.db.recaps.update('s1', { generation: 'other' })
      let release!: (r: Response) => void
      if (mode === 'during' || mode === 'stop' || mode === 'unset')
        send.mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              release = resolve
            }),
        )
      await click(accept)
      if (mode === 'during' || mode === 'stop' || mode === 'unset') {
        await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
        const signal = send.mock.calls[0]![1]!.signal!
        expect(signal.aborted).toBe(false)
        expect($('[data-testid=memory-share]').textContent).toContain('中止')
        if (mode === 'during') await h.db.recaps.update('s1', { generation: 'replacement' })
        else if (mode === 'unset') {
          h.env.nav.selectTab('settings')
          await settle()
          await h.store.update((s) => ({ ...s, defaultAgentId: null }))
          h.env.nav.selectTab('sessions')
          await settle()
        } else await click(byText('中止', 'ion-button'))
        await vi.waitFor(() => expect(signal.aborted).toBe(true))
        release(
          new Response(
            'data: {"choices":[{"index":0,"delta":{"content":"遅れて来た回答"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            { headers: { 'Content-Type': 'text/event-stream' } },
          ),
        )
        await vi.waitFor(() => expect(top().textContent).toContain('受信を終了しました'))
        expect(top().textContent).not.toContain('遅れて来た回答')
        expect(top().textContent).not.toContain('回答を待っています')
        return
      }
      if (mode === 'repeat') await click(accept)
      if (mode === 'accept' || mode === 'repeat') {
        await vi.waitFor(() => expect(top().textContent).toContain('保存の有無は接続先で確認'))
        const panel = $('[data-testid=memory-share]')
        expect(panel.textContent).toContain('接続1 の回答')
        expect(panel.textContent).toContain('保存の有無は接続先で確認')
        expect(panel.textContent).toContain('受信した内容')
        expect(send).toHaveBeenCalledOnce()
        const [url, init] = send.mock.calls[0]!
        expect(String(url)).toBe(site + '/v1/chat/completions')
        expect(JSON.parse(String(init?.body)).messages).toEqual([{ role: 'user', content: preview }])
      } else expect(send).not.toHaveBeenCalled()
    } finally {
      now.mockRestore()
      send.mockRestore()
      vi.unstubAllGlobals()
      AGENT_ORIGINS.hermes = previous
    }
  })
  async function openDetail(...args: Parameters<typeof savedConversation>) {
    const h = await savedConversation(...args)
    await click($('[data-session]'))
    await settle()
    return h
  }
  it('creates and edits standalone tasks, separates overdue and drops a removed draft', async () => {
    const h = await harness()
    await click($('[data-testid=tasks]'))
    await click($('[data-testid=add-task]'))
    expect(disabled($('[data-testid=save-task]'))).toBe(true)
    await input($('[data-testid=task-title]'), '図書館に返す')
    await ion($('ion-select'), 'ionChange', { value: '勉強' })
    await ion($('ion-toggle'), 'ionChange', { checked: true })
    const date = $('input[type=date]') as HTMLInputElement
    date.value = '2020-02-29'
    date.dispatchEvent(new Event('input', { bubbles: true }))
    await settle()
    await click($('[data-testid=save-task]'))
    await vi.waitFor(() => expect(top().textContent).toContain('図書館に返す'))
    const [row] = await h.db.tasks.toArray()
    expect(row).toMatchObject({ category: '勉強', urgent: true, due: '2020-02-29' })
    await ion($('[data-testid=task-filter]'), 'ionChange', { value: 'today' })
    expect(top().textContent).toContain('期限切れ（1）')
    await click($('[data-testid=edit-task]'))
    await input($('[data-testid=task-title]'), '返却日を確認')
    await click($('[data-testid=save-task]'))
    await vi.waitFor(() => expect(top().textContent).toContain('返却日を確認'))
    h.overlays.confirmAnswers.push(false)
    await click($('[data-action=remove]'))
    expect(h.overlays.confirmMessages.at(-1)).toContain('未確認の操作記録')
    await click($('[data-testid=edit-task]'))
    await h.db.tasks.delete(row!.id)
    await vi.waitFor(() => expect(top().querySelector('[data-testid=task-title]')).toBeNull())
    expect(await h.db.tasks.count()).toBe(0)
  })
  it.each([
    'tab',
    'return',
    'will',
    'hidden',
    'covered',
    'tab-hidden',
    'aria-hidden',
    'roundtrip',
    'background',
    'hide',
    'both',
    'erase-hidden',
    'same',
  ])('validates task screen while queued (%s)', async (reason) => {
    const h = await harness()
    await click($('[data-testid=tasks]'))
    await click($('[data-testid=add-task]'))
    await input($('[data-testid=task-title]'), '資料確認')
    const page = top()
    const { wait, release } = pause()
    const create = tasks.createTask
    const pending = vi.spyOn(tasks, 'createTask').mockImplementationOnce(async (...args) => {
      await wait
      return create(...args)
    })
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    try {
      await click($('[data-testid=save-task]'))
      if (reason === 'tab' || reason === 'return') h.env.nav.selectTab('settings')
      if (reason === 'return' || reason === 'same') h.env.nav.selectTab('home')
      if (reason === 'will')
        page.closest('ion-tabs')!.dispatchEvent(new CustomEvent('ionTabsWillChange', { detail: { tab: 'settings' } }))
      if (reason === 'tab-hidden') page.closest('ion-tab')!.classList.add('tab-hidden')
      if (reason === 'aria-hidden') page.closest('ion-tab')!.setAttribute('aria-hidden', 'true')
      if (reason === 'roundtrip') {
        window.dispatchEvent(new Event('pagehide'))
        window.dispatchEvent(new Event('pageshow'))
      }
      if (reason === 'hidden') page.hidden = true
      if (reason === 'covered') page.classList.add('ion-page-hidden')
      if (reason === 'background' || reason === 'both' || reason === 'erase-hidden') {
        hidden.mockReturnValue(true)
        document.dispatchEvent(new Event('visibilitychange'))
      }
      if (reason === 'hide' || reason === 'both') window.dispatchEvent(new Event('pagehide'))
      if (reason === 'both') hidden.mockReturnValue(false)
      release()
      await expect(pending.mock.results[0]!.value).resolves.toBe(reason === 'same' ? 'saved' : 'expired')
      await settle()
      expect(await h.db.tasks.count()).toBe(reason === 'same' ? 1 : 0)
      if (['background', 'hide', 'both', 'erase-hidden'].includes(reason)) {
        expect(h.overlays.toasts).toHaveLength(0)
        if (reason === 'erase-hidden') {
          await h.env.deleteAll()
          await vi.waitFor(() => $('[data-testid=ob-close]'))
          expect(h.overlays.toasts.map((t) => t.message)).toEqual(['スマホ内のデータを削除しました'])
          h.overlays.toasts.length = 0
        }
        hidden.mockReturnValue(false)
        if (reason === 'hide') window.dispatchEvent(new Event('pageshow'))
        else document.dispatchEvent(new Event('visibilitychange'))
        expect(h.overlays.toasts).toHaveLength(reason === 'erase-hidden' ? 0 : 1)
        window.dispatchEvent(new Event('pageshow'))
        document.dispatchEvent(new Event('visibilitychange'))
      }
      expect(h.overlays.toasts.map((t) => t.message)).toEqual(
        reason === 'same' || reason === 'erase-hidden' ? [] : ['画面が切り替わったため保存できませんでした。'],
      )
      if (reason === 'return') {
        expect(($('[data-testid=task-title]') as HTMLIonInputElement).value).toBe('資料確認')
        await click($('[data-testid=save-task]'))
        await vi.waitFor(async () => expect((await h.db.tasks.toArray())[0]?.title).toBe('資料確認'))
      }
    } finally {
      release()
      pending.mockRestore()
      hidden.mockRestore()
    }
  })
  it('groups two pending task changes into one notice after foreground', async () => {
    const h = await harness()
    const row = {
      createdAt: 1,
      category: '個人' as const,
      revision: 1,
      status: 'open' as const,
      due: null,
      urgent: false,
    }
    await h.db.tasks.bulkAdd(['資料', '日程'].map((id) => ({ ...row, id, title: id })))
    await click($('[data-testid=tasks]'))
    await ion($('[data-testid=task-filter]'), 'ionChange', { value: 'all' })
    await vi.waitFor(() => expect(top().querySelectorAll('[data-action=done]')).toHaveLength(2))
    const { wait, release } = pause()
    const change = tasks.changeTask
    const pending = vi.spyOn(tasks, 'changeTask').mockImplementation(async (...args) => {
      await wait
      return change(...args)
    })
    try {
      for (const button of top().querySelectorAll<HTMLElement>('[data-action=done]')) await click(button)
      expect(pending).toHaveBeenCalledTimes(2)
      window.dispatchEvent(new Event('pagehide'))
      release()
      await expect(Promise.all(pending.mock.results.map((r) => r.value))).resolves.toEqual(['expired', 'expired'])
      await settle()
      expect(h.overlays.toasts).toHaveLength(0)
      window.dispatchEvent(new Event('pageshow'))
      document.dispatchEvent(new Event('visibilitychange'))
      expect(h.overlays.toasts.map((t) => t.message)).toEqual([
        '画面が切り替わったため、変更を2件保存できませんでした。',
      ])
      expect((await h.db.tasks.toArray()).map((t) => t.status)).toEqual(['open', 'open'])
    } finally {
      release()
      pending.mockRestore()
    }
  })
  it('aborts a promotion across a tab round trip during its transaction', async () => {
    const h = await openDetail([], [], true)
    const id = await h.db.minutes.add({ sessionId: 's1', at: 1500, kind: 'todo', text: '資料確認', answer: '' })
    await ion($('[data-testid=detail-tabs]'), 'ionChange', { value: 'minutes' })
    await vi.waitFor(() => expect($('[data-action=promote]')).toBeTruthy())
    const leave = () => {
      h.db.tasks.hook('creating').unsubscribe(leave)
      h.env.nav.selectTab('settings')
      h.env.nav.selectTab('sessions')
    }
    h.db.tasks.hook('creating', leave)
    await click($('[data-action=promote]'))
    await vi.waitFor(() =>
      expect(h.overlays.toasts.map((t) => t.message)).toEqual(['画面が切り替わったため保存できませんでした。']),
    )
    expect(await h.db.tasks.count()).toBe(0)
    expect((await h.db.minutes.get(id))?.revision).toBeUndefined()
  })
  it('explains how to recover from an unusable suggestion', async () => {
    const h = await openDetail([], [], true)
    await h.db.minutes.add({ sessionId: 's1', at: 1500, kind: 'todo', text: '\u200b\u0085\u200e', answer: '' })
    await ion($('[data-testid=detail-tabs]'), 'ionChange', { value: 'minutes' })
    await vi.waitFor(() => expect($('[data-action=promote]')).toBeTruthy())
    await click($('[data-action=promote]'))
    await vi.waitFor(() => expect(h.overlays.toasts.at(-1)?.message).toContain('ホームの「やること」'))
    expect(await h.db.tasks.count()).toBe(0)
  })
  it('shares one action between saved minutes and Home and returns its state on removal', async () => {
    const h = await openDetail([], [], true)
    const id = await h.db.minutes.add({ sessionId: 's1', at: 1500, kind: 'todo', text: '資料を送る', answer: '' })
    await ion($('[data-testid=detail-tabs]'), 'ionChange', { value: 'minutes' })
    const action = async (name: string) => {
      const selector = '[data-action="' + name + '"]'
      await vi.waitFor(() => {
        expect($(selector)).toBeTruthy()
        expect(disabled($(selector))).toBe(false)
      })
      await click($(selector))
    }
    await action('done')
    await vi.waitFor(async () => expect((await h.db.minutes.get(id))?.status).toBe('done'))
    // The write can commit before the minutes view receives its new revision.
    await vi.waitFor(() => expect($('[data-action=reopen]')).toBeTruthy())
    await action('promote')
    await vi.waitFor(async () => expect(await h.db.tasks.count()).toBe(1))
    h.env.nav.selectTab('home')
    await settle()
    await click($('[data-testid=tasks]'))
    await ion($('[data-testid=task-filter]'), 'ionChange', { value: 'all' })
    await vi.waitFor(() => expect(top().textContent).toContain('資料を送る'))
    await action('dismiss')
    await action('restore')
    await action('reopen')
    await vi.waitFor(async () => expect((await h.db.tasks.toArray())[0]?.status).toBe('open'))
    h.env.nav.selectTab('sessions')
    await settle()
    await action('done')
    await vi.waitFor(async () => expect((await h.db.tasks.toArray())[0]?.status).toBe('done'))
    h.env.nav.selectTab('home')
    await settle()
    await vi.waitFor(() => expect($('[data-action=reopen]')).toBeTruthy())
    const dialog = pause()
    const confirm = vi.spyOn(h.overlays, 'confirm').mockImplementationOnce(async () => {
      await dialog.wait
      return true
    })
    await action('remove')
    expect(confirm).toHaveBeenCalledTimes(1)
    h.env.nav.selectTab('sessions')
    h.env.nav.selectTab('home')
    dialog.release()
    await vi.waitFor(() =>
      expect(h.overlays.toasts.at(-1)?.message).toBe('画面が切り替わったため保存できませんでした。'),
    )
    expect(await h.db.tasks.count()).toBe(1)
    confirm.mockResolvedValueOnce(true)
    await action('remove')
    await vi.waitFor(async () => expect(await h.db.tasks.count()).toBe(0))
    expect(await h.db.minutes.get(id)).toMatchObject({ status: 'done', text: '資料を送る' })
  })
  async function editor() {
    const h = await openDetail([], [{ sessionId: 's1', at: 1100, text: '返事', speaker: 'unknown' }])
    await vi.waitFor(() => expect($('[data-testid=edit-transcript]')).toBeTruthy())
    await click($('[data-testid=edit-transcript]'))
    await vi.waitFor(() => expect($('[data-text="0"]')).toBeTruthy())
    return h
  }
  it('only includes English hesitations on request', async () => {
    await editor()
    await input($('[data-text="0"]'), 'OK, um,')
    await click($('[data-testid=cleanup-fillers]'))
    expect(top().querySelector('[data-clean]')).toBeNull()
    await click($('[data-testid=cleanup-english]'))
    expect($('[data-clean="0"]').textContent).toContain('変更後　OK')
  })
  it.each([
    ['a'.repeat(2000), 'a', 'abc', '2,000文字'],
    ['ab', 'b', 'b ', '変わりません'],
    ['ab', 'b', 'x\ny', '改行'],
  ])('identifies invalid replacements %#', async (text, before, after, reason) => {
    await editor()
    await input($('[data-text="1"]'), text)
    await input($('[data-testid=cleanup-before]'), before)
    await input($('[data-testid=cleanup-after]'), after)
    await click($('[data-testid=cleanup-terms]'))
    expect($('[role=status]').textContent).toContain('発言2')
    expect($('[role=status]').textContent).toContain(reason)
  })
  it('shows the failing turn for ambiguous terms without offering partial cleanup', async () => {
    await editor()
    await input($('[data-text="0"]'), 'ああ')
    await input($('[data-text="1"]'), 'あああ')
    await input($('[data-testid=cleanup-before]'), 'ああ')
    await input($('[data-testid=cleanup-after]'), 'はい')
    await click($('[data-testid=cleanup-terms]'))
    expect(top().textContent).toContain('発言2で一致箇所が重なります')
    expect(top().querySelector('[data-testid=cleanup-apply]')).toBeNull()
    await input($('[data-testid=cleanup-after]'), '😀'.repeat(251))
    expect(top().textContent).toContain('上限を超えています')
    expect(disabled($('[data-testid=cleanup-terms]'))).toBe(true)
  })
  it('invalidates cleanup on rename and closes previews without blaming edits on a failed save', async () => {
    const h = await editor()
    await click($('[data-testid=add-person]'))
    await input($('[data-person="0"]'), '担当')
    await input($('[data-text="0"]'), 'えーと、資料')
    await click($('[data-testid=cleanup-fillers]'))
    await input($('[data-person="0"]'), '記録係')
    expect(top().querySelector('[data-clean]')).toBeNull()
    await click($('[data-testid=cleanup-fillers]'))
    vi.spyOn(h.db.segments, 'bulkUpdate').mockRejectedValueOnce(new Error('private'))
    await click($('[data-testid=save-transcript]'))
    await vi.waitFor(() => expect(top().textContent).toContain('保存できませんでした'))
    expect(top().querySelector('[data-clean]')).toBeNull()
    expect(top().textContent).not.toContain('編集内容が変わりました')
  })
  it('keeps the save error alongside pending cleanup instructions', async () => {
    const h = await editor()
    await input($('[data-text="0"]'), 'えーと、テスト')
    vi.spyOn(h.db.segments, 'bulkUpdate').mockRejectedValueOnce(new Error('private'))
    await click($('[data-testid=save-transcript]'))
    await vi.waitFor(() => expect(top().textContent).toContain('保存できませんでした'))
    await click($('[data-testid=cleanup-fillers]'))
    await ion($('[data-clean="0"]'), 'ionChange', { checked: true })
    expect(top().textContent).toContain('保存できませんでした')
    expect(top().textContent).toContain('反映するか候補を閉じてください')
    expect(disabled($('[data-testid=save-transcript]'))).toBe(true)
  })
  it('blocks Save while cleanup picks are pending and identifies duplicate speech by original turn', async () => {
    const h = await editor()
    for (const i of [0, 1]) await input($('[data-text="' + i + '"]'), 'えーと、同じ')
    await click($('[data-testid=cleanup-fillers]'))
    await ion($('[data-clean="1"]'), 'ionChange', { checked: true })
    expect(disabled($('[data-testid=save-transcript]'))).toBe(true)
    expect(top().textContent).toContain('反映するか候補を閉じてください')
    await click($('[data-testid=save-transcript]'))
    expect((await storage.sessionDetail(h.db, 's1'))?.segments[0]?.editedText).toBeUndefined()
    await click(byText('候補を閉じる', 'ion-item'))
    expect(disabled($('[data-testid=save-transcript]'))).toBe(false)
  })

  it('defers retention while editing a completed linked task from Home alone', async () => {
    const { reconcile, grace } = await import('../src/retention')
    const h = await savedConversation()
    await h.db.tasks.add({
      id: 'linked',
      sessionId: 's1',
      title: '完了',
      createdAt: 1,
      revision: 1,
      category: '仕事',
      urgent: false,
      due: null,
      status: 'done',
    })
    const at = Date.now() - grace
    await reconcile(h.db, { days: 30, revision: undefined, active: () => true }, () => at)
    await reconcile(h.db, undefined, () => at + grace - 1)
    h.env.nav.selectTab('home')
    await settle()
    await click($('[data-testid=tasks]'))
    await ion($('[data-testid=task-filter]'), 'ionChange', { value: 'all' })
    await vi.waitFor(() => expect($('[data-testid=edit-task]')).toBeTruthy())
    await click($('[data-testid=edit-task]'))
    await reconcile(h.db, undefined, () => at + grace)
    expect(await h.db.sessions.get('s1')).toBeDefined()
    expect(await h.db.tasks.count()).toBe(1)
    await click(byText('キャンセル', 'ion-button'))
    await reconcile(h.db, undefined, () => at + grace)
    expect(await h.db.sessions.get('s1')).toBeUndefined()
    expect(await h.db.tasks.count()).toBe(0)
  })
  it('defers retention while the conversation or its editor is open', async () => {
    const { reconcile, grace } = await import('../src/retention')
    const h = await editor()
    const at = Date.now() - grace
    await reconcile(h.db, { days: 30, revision: undefined, active: () => true }, () => at)
    await reconcile(h.db, undefined, () => at + grace - 1)
    const check = () => reconcile(h.db, undefined, () => at + grace)
    await check()
    expect(await h.db.sessions.get('s1')).toBeDefined()
    h.env.nav.pop()
    await settle()
    await vi.waitFor(() => expect(top().textContent).toContain('自動削除を保留'))
    await check()
    expect(await h.db.sessions.get('s1')).toBeDefined()
    h.env.nav.pop()
    await settle()
    await check()
    expect(await h.db.sessions.get('s1')).toBeUndefined()
  })
  it('undoes reviewed cleanup without losing subsequent typing or assignments', async () => {
    const h = await editor()
    await input($('[data-text="0"]'), 'えっと、木曜です。')
    await input($('[data-text="1"]'), 'えーと、まだ仮です。')
    await click($('[data-testid=cleanup-fillers]'))
    expect(disabled($('[data-testid=cleanup-apply]'))).toBe(true)
    for (const i of [0, 1]) await ion($('[data-clean="' + i + '"]'), 'ionChange', { checked: true })
    await click($('[data-testid=cleanup-apply]'))
    expect(($('[data-text="0"]') as HTMLTextAreaElement).value).toBe('木曜です。')
    expect((await storage.sessionDetail(h.db, 's1'))?.segments[0]?.editedText).toBeUndefined()
    await input($('[data-text="1"]'), '後の手直し')
    await click($('[data-testid=add-person]'))
    await input($('[data-person="0"]'), '記録係')
    await ion($('[data-speech="0"]'), 'ionChange', { checked: true })
    await click($('[data-assign="0"]'))
    await click($('[data-testid=cleanup-undo]'))
    expect(top().textContent).toContain('1件を戻しました。手直しを残した発言は1件です。')
    expect(($('[data-text="0"]') as HTMLTextAreaElement).value).toBe('えっと、木曜です。')
    expect(($('[data-text="1"]') as HTMLTextAreaElement).value).toBe('後の手直し')
    expect($('[data-speech="0"]').textContent).toContain('話者1・記録係')
    await click($('[data-testid=save-transcript]'))
    await vi.waitFor(async () =>
      expect((await storage.sessionDetail(h.db, 's1'))?.segments[1]?.editedText).toBe('後の手直し'),
    )
    const saved = await storage.sessionDetail(h.db, 's1')
    expect(saved?.segments[0]).toMatchObject({
      text: 'こんにちは',
      editedText: 'えっと、木曜です。',
      participantId: saved?.session.participants?.[0]?.id,
    })
  })
  it('invalidates stale term previews and only applies selected rows', async () => {
    await editor()
    await input($('[data-text="0"]'), '東京と東京都')
    await input($('[data-text="1"]'), '東京')
    await input($('[data-testid=cleanup-before]'), '東京')
    await input($('[data-testid=cleanup-after]'), '新東京')
    await click($('[data-testid=cleanup-terms]'))
    await ion($('[data-clean="0"]'), 'ionChange', { checked: true })
    await input($('[data-text="0"]'), '東京から東京へ')
    expect(top().querySelector('[data-testid=cleanup-apply]')).toBeNull()
    await click($('[data-testid=cleanup-terms]'))
    await ion($('[data-clean="0"]'), 'ionChange', { checked: true })
    await click($('[data-testid=cleanup-apply]'))
    expect(($('[data-text="0"]') as HTMLTextAreaElement).value).toBe('新東京から新東京へ')
    expect(($('[data-text="1"]') as HTMLTextAreaElement).value).toBe('東京')
  })
  it('groups speaker evidence by reason and pages each group', async () => {
    const h = await openDetail(
      [],
      Array.from({ length: 21 }, (_, i) => ({
        sessionId: 's1',
        at: 1500 + i,
        text: 'えっと、未割り当て' + i,
        speaker: 'unknown' as const,
      })),
    )
    await h.db.sessions.update('s1', {
      participants: Array.from({ length: 3 }, () => ({ id: crypto.randomUUID(), name: '同名' })),
    })
    await vi.waitFor(() => expect($('[data-testid=edit-transcript]')).toBeTruthy())
    await click($('[data-testid=edit-transcript]'))
    await vi.waitFor(() => expect(top().textContent).toContain('参加者が未割り当てです（22件）'))
    await click($('[data-testid=warnings-next]'))
    expect($('details').textContent).toContain('発言22')
    await click($('[data-testid=cleanup-fillers]'))
    expect($('details').textContent).toContain('発言22')
  })
  it('labels the automatic title and stages a prepared correction only in the editor', async () => {
    const h = await openDetail([], [{ sessionId: 's1', at: 1500, text: 'えーと、締め切り', speaker: 'other' }])
    await h.db.sessions.update('s1', {
      post: { phase: 'done', spent: 2, total: 2, revision: 0, id: 'job', attempts: 1, title: '提出日' },
    })
    await vi.waitFor(() => expect(top().textContent).toContain('AI案　提出日'))
    expect(top().textContent).toContain('AI利用 2 / 2回')
    await click($('[data-testid=edit-transcript]'))
    await vi.waitFor(() => expect($('[data-prepared]')).toBeTruthy())
    await click($('[data-prepared]'))
    expect(top().textContent).toContain('下書きで変更済み')
    expect((await h.db.segments.toArray()).every((r) => !r.editedText)).toBe(true)
  })
  it('reviews cleanup across pages and commits only checked utterances', async () => {
    const h = await openDetail(
      [],
      Array.from({ length: 21 }, (_, i) => ({
        sessionId: 's1',
        at: 1100 + i,
        text: 'えーと、項目' + i,
        speaker: 'other' as const,
      })),
    )
    await vi.waitFor(() => expect($('[data-testid=edit-transcript]')).toBeTruthy())
    await click($('[data-testid=edit-transcript]'))
    await vi.waitFor(() => expect($('[data-testid=cleanup-fillers]')).toBeTruthy())
    await click($('[data-testid=cleanup-fillers]'))
    expect(top().querySelectorAll('[data-clean]')).toHaveLength(20)
    await ion($('[data-clean="0"]'), 'ionChange', { checked: true })
    expect($('[data-clean="0"]').textContent).toContain('発言2　')
    await click($('[data-testid=speech-next]'))
    expect($('[data-speech="0"]').textContent).toContain('発言21')
    await click($('[data-testid=cleanup-next]'))
    expect($('[data-clean="20"]').textContent).toContain('発言22　')
    expect(top().querySelectorAll('[data-clean]')).toHaveLength(1)
    await ion($('[data-clean="20"]'), 'ionChange', { checked: true })
    await click($('[data-testid=cleanup-apply]'))
    await click($('[data-testid=save-transcript]'))
    await vi.waitFor(async () => {
      const detail = await storage.sessionDetail(h.db, 's1')
      expect(detail?.segments.filter((row) => row.editedText).map((row) => row.editedText)).toEqual(['項目0', '項目20'])
    })
    expect(await h.db.usage.count()).toBe(0)
  })
  it('assigns multiple finals, swaps repeated names, preserves drafts over late writes and restores original speech', async () => {
    const h = await editor()
    for (const i of [0, 1]) {
      await click($('[data-testid=add-person]'))
      expect(disabled($('[data-testid=save-transcript]'))).toBe(true)
      await input($(`[data-person="${i}"]`), '記録係')
      await ion($(`[data-speech="${i}"]`), 'ionChange', { checked: true })
    }
    await click($('[data-assign="0"]'))
    expect($('[data-speech="1"]').textContent).toContain('話者1・記録係')
    await ion($('[data-speech="1"]'), 'ionChange', { checked: true })
    await click($('[data-assign="1"]'))
    const first = $('ion-select-option').getAttribute('value')
    await ion($('ion-select'), 'ionChange', { value: first })
    await click($('[data-swap="1"]'))
    expect($('[data-speech="1"]').textContent).toContain('話者1・記録係')
    expect($('[data-speech="0"]').textContent).toContain('話者2・記録係')
    await input($('[data-text="0"]'), '訂正   後')
    await click(byText('空白を整理して確認', 'ion-item'))
    await appendMinutesIfSaved(h.db, [{ sessionId: 's1', at: 1250, kind: 'topic', text: '追加', answer: '' }])
    await settle()
    expect(($('[data-text="0"]') as HTMLTextAreaElement).value).toBe('訂正 後')
    await click($('[data-testid=save-transcript]'))
    await vi.waitFor(() => expect(top().textContent).toContain('編集前'))
    for (const notice of ['割り当てた参加者名', '編集前']) {
      const label = Array.from(top().querySelectorAll('ion-label')).find((el) => el.textContent?.includes(notice))
      expect(label?.style.whiteSpace).toBe('normal')
      expect(label?.style.overflowWrap).toBe('anywhere')
    }
    const saved = await storage.sessionDetail(h.db, 's1')
    expect(saved?.segments[0]).toMatchObject({
      participantId: saved?.session.participants?.[1]?.id,
      editedText: '訂正 後',
      text: 'こんにちは',
    })
    await click($('[data-testid=edit-transcript]'))
    await vi.waitFor(() => expect($('[data-restore="0"]')).toBeTruthy())
    await click($('[data-restore="0"]'))
    await click($('[data-testid=save-transcript]'))
    await vi.waitFor(async () =>
      expect((await storage.sessionDetail(h.db, 's1'))?.segments[0]?.editedText).toBeUndefined(),
    )
  })
  it('keeps unsaved text on a failed save or conflict and reloads only when requested', async () => {
    const h = await editor()
    await input($('[data-text="0"]'), '下書き')
    const fail = vi.spyOn(h.db.segments, 'bulkUpdate').mockRejectedValueOnce(new Error('private'))
    await click($('[data-testid=save-transcript]'))
    await vi.waitFor(() => expect(top().textContent).toContain('保存できませんでした'))
    expect(h.overlays.toasts.some((t) => t.message.includes('保存できませんでした'))).toBe(false)
    expect($('ion-footer [role=alert]').textContent).toContain('保存できませんでした')
    expect($('ion-footer [role=alert]').style.color).toBe('var(--ion-color-danger)')
    fail.mockRestore()
    expect(top().textContent).not.toContain('private')
    await h.db.sessions.update('s1', { transcriptRevision: 1 })
    await vi.waitFor(() => expect(top().textContent).toContain('別の画面で編集'))
    expect(disabled($('[data-testid=save-transcript]'))).toBe(true)
    expect(($('[data-text="0"]') as HTMLTextAreaElement).value).toBe('下書き')
    await click(byText('読み直す', 'ion-button'))
    await vi.waitFor(() => expect($('[data-text="0"]').getAttribute('value')).toBe('こんにちは'))
  })
  it('keeps one footer through repeated failures and a read error, then clears it on success', async () => {
    const h = await editor()
    await input($('[data-text="0"]'), '再試行')
    const save = vi.spyOn(storage, 'saveTranscript').mockRejectedValue(new Error('private'))
    for (const n of [1, 2]) {
      await click($('[data-testid=save-transcript]'))
      await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(n))
      expect(top().querySelectorAll('ion-footer [role=alert]')).toHaveLength(1)
    }
    save.mockRestore()
    const read = vi.spyOn(storage, 'sessionDetail').mockRejectedValue(new Error('private'))
    await h.db.sessions.update('s1', { title: '改名' })
    await vi.waitFor(() => expect(top().textContent).toContain('下書きを保持'))
    expect(top().querySelectorAll('ion-footer [role=alert]')).toHaveLength(1)
    expect(h.overlays.toasts.filter((t) => t.message.includes('保存できませんでした'))).toHaveLength(0)
    read.mockRestore()
    await click(byText('再試行', 'ion-button'))
    await vi.waitFor(() => expect($('[data-testid=save-transcript]')).toBeTruthy())
    await click($('[data-testid=save-transcript]'))
    // The read failure affected both the editor and the detail page underneath it.
    await vi.waitFor(() => expect($('[data-testid=detail-retry]')).toBeTruthy())
    expect(top().querySelector('ion-footer [role=alert]')).toBeNull()
    await click($('[data-testid=detail-retry]'))
    await vi.waitFor(() => expect($('[data-testid=detail-transcript]').textContent).toContain('再試行'))
    await vi.waitFor(() => expect($('[data-testid=edit-transcript]')).toBeTruthy())
    expect(top().querySelector('[role=alert]')).toBeNull()
  })
  it('retains edits, names and selection through a failed detail read but clears them on deletion', async () => {
    const h = await editor()
    await click($('[data-testid=add-person]'))
    expect(top().textContent).toContain('書き出しに含まれます')
    await input($('[data-person="0"]'), '記録係')
    await input($('[data-text="0"]'), '訂正予定')
    await ion($('[data-speech="0"]'), 'ionChange', { checked: true })
    const read = vi.spyOn(storage, 'sessionDetail').mockRejectedValue(new Error('private'))
    await h.db.sessions.update('s1', { title: '変更' })
    await vi.waitFor(() => expect(top().textContent).toContain('下書きを保持'))
    expect(top().querySelector('[data-testid=save-transcript]')).toBeNull()
    read.mockRestore()
    await click(byText('再試行', 'ion-button'))
    await vi.waitFor(() => expect($('[data-assign="0"]').textContent).toContain('記録係'))
    expect($('[data-text="0"]').getAttribute('value')).toBe('訂正予定')
    await storage.deleteSession(h.db, 's1')
    await vi.waitFor(() => expect(top().textContent).toContain('この会話は見つかりません。'))
    expect(top().querySelector('[data-text]')).toBeNull()
  })
  it('never reports a competing edit while leaving after a successful save', async () => {
    const h = await editor()
    await input($('[data-text="0"]'), '保存成功')
    const pop = vi.spyOn(h.env.nav, 'pop').mockImplementationOnce(() => {})
    await click($('[data-testid=save-transcript]'))
    await vi.waitFor(() => expect(pop).toHaveBeenCalled())
    await h.store.refreshSessions()
    await settle()
    expect(top().textContent).not.toContain('別の画面で編集')
    expect(disabled($('[data-testid=save-transcript]'))).toBe(true)
  })
  it.each(['before', 'writing'])(
    'rejects Back starting %s a correction and explains the rollback once',
    async (when) => {
      const h = await editor()
      await input($('[data-text="0"]'), '取消対象')
      const nav = top().closest('ion-nav')!
      const leave = () => nav.dispatchEvent(new Event('ionNavWillChange'))
      if (when === 'before') leave()
      else {
        const startBack = () => {
          h.db.sessions.hook('updating').unsubscribe(startBack)
          leave()
        }
        h.db.sessions.hook('updating', startBack)
      }
      await click($('[data-testid=save-transcript]'))
      await vi.waitFor(() =>
        expect(h.overlays.toasts.map((t) => t.message)).toEqual(['画面が切り替わったため保存できませんでした。']),
      )
      const detail = await storage.sessionDetail(h.db, 's1')
      expect(detail?.session.transcriptRevision).toBeUndefined()
      expect(detail?.segments[0]?.editedText).toBeUndefined()
      nav.dispatchEvent(new Event('ionNavDidChange'))
      expect(($('[data-text="0"]') as HTMLTextAreaElement).value).toBe('取消対象')
      await click($('[data-testid=save-transcript]'))
      await vi.waitFor(async () =>
        expect((await storage.sessionDetail(h.db, 's1'))?.segments[0]?.editedText).toBe('取消対象'),
      )
    },
  )
  it.each(['back', 'during', 'cancel', 'failed-nav', 'tab'])(
    'checks editor lifetime before a queued correction (%s)',
    async (exit) => {
      const h = await editor()
      const nav = top().closest('ion-nav')!
      await input($('[data-text="0"]'), '待機中の訂正')
      const { wait, release } = pause()
      const save = storage.saveTranscript
      const pending = vi.spyOn(storage, 'saveTranscript').mockImplementationOnce(async (...args) => {
        await wait
        return save(...args)
      })
      await click($('[data-testid=save-transcript]'))
      if (exit === 'back') h.env.nav.pop()
      else if (exit === 'tab') h.env.nav.selectTab('settings')
      else {
        nav.dispatchEvent(new Event('ionNavWillChange'))
        if (exit === 'cancel') nav.dispatchEvent(new Event('ionNavDidChange'))
        if (exit === 'failed-nav') Object.assign(nav, { isTransitioning: false })
      }
      await settle()
      release()
      const expired = exit === 'back' || exit === 'during'
      await expect(pending.mock.results[0]!.value).resolves.toBe(expired ? 'expired' : 'saved')
      const detail = await storage.sessionDetail(h.db, 's1')
      expect(detail?.session.transcriptRevision).toBe(expired ? undefined : 1)
      expect(detail?.segments[0]?.editedText).toBe(expired ? undefined : '待機中の訂正')
      expect(h.overlays.toasts.filter((t) => t.message.includes('保存できませんでした'))).toHaveLength(expired ? 1 : 0)
    },
  )
  it.each(['erase', 'back', 'tab'])('reports a failed correction after leaving unless erased (%s)', async (exit) => {
    const h = await editor()
    await input($('[data-text="0"]'), '保存失敗')
    let fail!: () => void
    vi.spyOn(storage, 'saveTranscript').mockImplementationOnce(
      () =>
        new Promise<never>((_resolve, reject) => {
          fail = () => reject(new Error('private'))
        }),
    )
    await click($('[data-testid=save-transcript]'))
    if (exit === 'erase') await h.env.deleteAll()
    else if (exit === 'tab') h.env.nav.selectTab('settings')
    else h.env.nav.pop()
    await settle()
    fail()
    await settle()
    expect(h.overlays.toasts.filter((t) => t.message.includes('保存できませんでした'))).toHaveLength(
      exit === 'erase' ? 0 : 1,
    )
  })
  it('closes the glasses question from Home', async () => {
    const h = await harness()
    const closeAsk = vi.fn()
    Object.assign(h.controller, { closeAsk })
    h.controller.setState({ asking: true })
    await settle()
    await click($('[data-testid=ask-close]'))
    expect(closeAsk).toHaveBeenCalledOnce()
  })
  it('closes the reader from Home', async () => {
    const h = await harness()
    const closeReader = vi.fn()
    Object.assign(h.controller, { closeReader })
    h.controller.setState({ reading: true })
    await settle()
    await click($('[data-testid=reader-close]'))
    expect(closeReader).toHaveBeenCalledOnce()
  })
  it('warns on the phone when reader content may be stale', async () => {
    const h = await harness()
    h.controller.setState({ reading: true, displayFailed: true })
    const warnings = () => h.overlays.toasts.filter((t) => t.message.includes('古い内容'))
    await vi.waitFor(() => expect(warnings()).toHaveLength(1))
    h.controller.setState({ reading: false, displayFailed: true })
    await settle()
    expect(warnings()).toHaveLength(1)
    h.controller.setState({ displayFailed: false })
    await settle()
    h.controller.setState({ displayFailed: true })
    await vi.waitFor(() => expect(warnings()).toHaveLength(2))
  })
  it('opens the selected finished conversation on the glasses, reports refusal and offers close', async () => {
    const h = await savedConversation()
    const openReader = vi.fn(() => false),
      closeReader = vi.fn()
    Object.assign(h.controller, { openReader, closeReader })
    await click($('[data-session]'))
    await settle()
    await click($('[data-testid=read-glasses]'))
    expect(openReader).toHaveBeenCalledWith('s1')
    expect(h.overlays.toasts.at(-1)?.message).toContain('グラスの接続')
    h.controller.setState({ reading: true, readingId: 'other' })
    await settle()
    await click($('[data-testid=read-glasses]'))
    expect(openReader).toHaveBeenCalledTimes(2)
    h.controller.setState({ reading: true, readingId: 's1' })
    await settle()
    await click($('[data-testid=read-glasses]'))
    expect(closeReader).toHaveBeenCalledOnce()
  })
  it('explains an unavailable fix and hides place editing on an unfinished row', async () => {
    const h = await openDetail()
    await h.db.places.add({ sessionId: 's1', version: 'v', kind: 'unavailable' })
    await vi.waitFor(() => expect($('[data-testid=place-edit]').textContent).toContain('位置情報の許可'))
    await h.db.sessions.update('s1', { endedAt: null })
    await vi.waitFor(() => expect(top().querySelector('[data-testid=place-edit]')).toBeNull())
  })
  it('discards an open place draft after bulk deletion', async () => {
    const h = await openDetail()
    await h.db.places.add({ sessionId: 's1', version: 'v', kind: 'label', label: '消す場所' })
    await vi.waitFor(() => expect($('[data-testid=place-edit]').textContent).toContain('消す場所'))
    await click($('[data-testid=place-edit]'))
    await input($('[data-testid=place-label]'), '消す場所の編集')
    await h.db.places.clear()
    await vi.waitFor(() => expect(top().querySelector('[data-testid=place-label]')).toBeNull())
    expect($('[data-testid=place-edit]').textContent).toContain('場所を入力')
    expect($('[data-testid=place-edit]').textContent).not.toContain('中断')
  })
  it('edits a local place in the header without adding it to detail payloads or exports', async () => {
    const h = await openDetail()
    await h.db.places.add({ sessionId: 's1', version: 'v', kind: 'area', latitude: 12.3, longitude: -45.6 })
    const place = () => $('[data-testid=place-edit]')
    await vi.waitFor(() => expect(place().textContent).toContain('-45.6'))
    await click(place())
    await input($('[data-testid=place-label]'), 'あ'.repeat(81))
    expect(disabled($('[data-testid=place-save]'))).toBe(true)
    await input($('[data-testid=place-label]'), '地点テスト限定')
    await click($('[data-testid=place-save]'))
    await vi.waitFor(() => expect(place().textContent).toContain('地点テスト限定'))
    expect(await h.db.places.get('s1')).not.toHaveProperty('latitude')
    const d = await storage.sessionDetail(h.db, 's1')
    if (!d) throw new Error('detail')
    expect(
      JSON.stringify([
        d,
        sessionText(d.session, d.segments, d.cues, d.minutes, true),
        sessionDocument(d.session, d.segments, d.cues, d.minutes, true),
      ]),
    ).not.toContain('地点テスト限定')
    await click(place())
    await click($('[data-testid=place-remove]'))
    await vi.waitFor(() => expect(place().textContent).toContain('場所を入力'))
    expect(await h.db.places.count()).toBe(0)
  })
  it('keeps a local name across late minutes and return navigation without sharing it', async () => {
    const h = await openDetail()
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    try {
      await vi.waitFor(() => expect($('[data-testid=rename]')).toBeTruthy())
      await click($('[data-testid=rename]'))
      await input($('[data-testid=title-input]'), '  ＡＢＣ💬  ')
      await appendMinutesIfSaved(h.db, [{ sessionId: 's1', at: 1250, kind: 'topic', text: '追加', answer: '' }])
      await vi.waitFor(() => expect(top().textContent).toContain('議事録（1）'))
      expect(($('[data-testid=title-input]') as HTMLInputElement).value).toBe('  ＡＢＣ💬  ')
      await click($('[data-testid=save-title]'))
      await vi.waitFor(() => expect($('[data-testid=rename]').textContent).toContain('ＡＢＣ💬'))
      const detail = await storage.sessionDetail(h.db, 's1')
      if (!detail) throw new Error('missing')
      expect(detail.minutes[0]?.text).toBe('追加')
      expect(sessionText(detail.session, detail.segments, detail.cues, detail.minutes)).not.toContain('ＡＢＣ')
      h.env.nav.pop()
      await settle()
      await input($('[data-testid=session-search]'), ' abc ')
      expect($('[data-session=s1]').textContent).toContain('ＡＢＣ💬')
      await click($('[data-session=s1]'))
      await vi.waitFor(() => expect($('[data-testid=rename]')).toBeTruthy())
      await click($('[data-testid=rename]'))
      await input($('[data-testid=title-input]'), '   ')
      await click($('[data-testid=save-title]'))
      await vi.waitFor(() => expect($('[data-testid=rename]').textContent).toContain('名前を付ける'))
      h.env.nav.pop()
      await settle()
      expect(top().textContent).toContain('条件に合う会話はありません')
      await click($('[data-testid=clear-search]'))
      expect($('[data-session=s1]')).toBeTruthy()
      expect(await h.db.usage.count()).toBe(0)
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  async function chooseMode(selector: string) {
    const segment = $('ion-segment[data-testid=mode-filter]')
    expect(segment.hasAttribute('scrollable')).toBe(true)
    const value = $('ion-segment-button' + selector, segment).getAttribute('value')
    segment.dispatchEvent(new CustomEvent('ionChange', { detail: { value } }))
    await settle()
    expect(segment.getAttribute('value')).toBe(value)
  }

  it('groups by stable mode ID and searches the live and original labels, year and title', async () => {
    const h = await savedConversation()
    const [s] = await listSessions(h.db)
    if (!s) throw new Error('missing')
    await h.db.sessions.update('s1', { modeName: '以前の名前' })
    await h.db.sessions.bulkAdd([
      { ...s, id: 's2', title: 'カフェ', startedAt: 1600 },
      { ...s, id: 's3', modeId: 'gone', startedAt: 1800 },
      { ...s, id: 's4', modeId: 'other', modeName: '会話（1）', startedAt: 1700 },
    ])
    await h.store.refreshSessions()
    await settle()
    const search = (value: string) => input($('[data-testid=session-search]'), value)
    expect($('[data-filter=conversation]').textContent).toBe('会話（2）　2件')
    expect($('[data-filter=gone]').textContent).toBe('会話（3）　1件')
    await search('以前')
    expect($('[data-session=s1]')).toBeTruthy()
    expect($('[data-testid=all-modes]').textContent).toContain('1件')
    await search('会話')
    await chooseMode('[data-filter=conversation]')
    expect([...top().querySelectorAll('[data-session]')].map((el) => el.getAttribute('data-session'))).toEqual([
      's2',
      's1',
    ])
    await search('ｶﾌｪ')
    expect($('[data-session=s2]')).toBeTruthy()
    expect($('[data-filter=gone]').textContent).toContain('0件')
    await search('こんにちは')
    expect(top().querySelector('[data-session]')).toBeNull()
    await search(String(new Date(1000).getFullYear()))
    await chooseMode('[data-testid=all-modes]')
    expect(top().querySelectorAll('[data-session]')).toHaveLength(4)
    await chooseMode('[data-filter=gone]')
    expect(top().querySelectorAll('[data-session]')).toHaveLength(1)
    await h.store.deleteSession('s3')
    await settle()
    expect(top().querySelectorAll('[data-session]')).toHaveLength(3)
    expect($('ion-segment[data-testid=mode-filter]').getAttribute('value')).toBe('all')
  })

  it('does not overwrite a concurrent rename, a deleted or unfinished session, or pending erase', async () => {
    const h = await savedConversation()
    const rename = (title: string) => h.store.renameSession('s1', undefined, title)
    expect(await rename('先')).toBe(true)
    expect(await rename('後')).toBe(false)
    expect((await h.db.sessions.get('s1'))?.title).toBe('先')
    await h.db.sessions.update('s1', { endedAt: null, title: undefined })
    expect(await rename('未終了')).toBe(false)
    await h.db.sessions.update('s1', { endedAt: 2000 })
    await h.db.deletion.add({ scope: 'all', id: 'pending' })
    expect(await rename('削除中')).toBe(false)
    await h.db.deletion.clear()
    await h.store.deleteSession('s1')
    expect(await rename('削除後')).toBe(false)
    expect(await h.db.sessions.count()).toBe(0)
  })

  it('retains the title draft on failed save and rejects overlong and directional control input', async () => {
    const h = await openDetail()
    await vi.waitFor(() => expect($('[data-testid=rename]')).toBeTruthy())
    await click($('[data-testid=rename]'))
    const type = (value: string) => input($('[data-testid=title-input]'), value)
    for (const invalid of ['💬'.repeat(81), 'a\u202eb', 'a\nb']) {
      await type(invalid)
      expect(disabled($('[data-testid=save-title]'))).toBe(true)
    }
    const title = '💬'.repeat(80)
    await type(title)
    expect(disabled($('[data-testid=save-title]'))).toBe(false)
    const save = vi.spyOn(h.store, 'renameSession').mockRejectedValueOnce(new Error('private detail'))
    await click($('[data-testid=save-title]'))
    expect(h.overlays.toasts.at(-1)?.message).toBe('会話名を保存できませんでした。もう一度お試しください。')
    await click($('[data-testid=save-title]'))
    await vi.waitFor(() => expect($('[data-testid=rename]').textContent).toContain(title))
    expect(save).toHaveBeenCalledTimes(2)
  })

  it('keeps a committed rename when list refresh fails and rejects expired editors', async () => {
    const h = await savedConversation()
    const expired = h.store.forScreens(() => false)
    await expect(expired.renameSession('s1', undefined, '古い画面')).rejects.toThrow()
    const list = vi.spyOn(storage, 'listSessions').mockRejectedValueOnce(new Error('private'))
    try {
      expect(await h.store.renameSession('s1', undefined, '保存済み')).toBe(true)
      expect(h.store.get().sessions).toBeNull()
      await h.store.refreshSessions()
      expect(h.store.get().sessions?.[0]?.title).toBe('保存済み')
    } finally {
      list.mockRestore()
    }
  })

  it('protects the local draft if another editor changes the title', async () => {
    const h = await openDetail()
    await vi.waitFor(() => expect($('[data-testid=rename]')).toBeTruthy())
    await click($('[data-testid=rename]'))
    await input($('[data-testid=title-input]'), '手元の下書き')
    await h.store.renameSession('s1', undefined, '先に保存')
    await vi.waitFor(() => expect(disabled($('[data-testid=save-title]'))).toBe(true))
    expect(top().textContent).toContain('会話名が変更されました')
    await click(byText('キャンセル', 'ion-button'))
    expect($('[data-testid=rename]').textContent).toContain('先に保存')
  })

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ] as const)(
    'reports a late rename failure after Back unless screens were erased, erase=%s conflict=%s',
    async (erase, conflict) => {
      const h = await openDetail()
      await vi.waitFor(() => expect($('[data-testid=rename]')).toBeTruthy())
      await click($('[data-testid=rename]'))
      await input($('[data-testid=title-input]'), '保存操作')
      let fail!: () => void
      vi.spyOn(h.store, 'renameSession').mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve, reject) => {
            fail = () => (conflict ? resolve(false) : reject(new Error('secret')))
          }),
      )
      await click($('[data-testid=save-title]'))
      if (erase) await h.env.deleteAll()
      else h.env.nav.pop()
      await settle()
      fail()
      await settle()
      const notice = conflict ? '会話が変更されました' : '会話名を保存できませんでした'
      expect(h.overlays.toasts.some((t) => t.message.includes(notice))).toBe(!erase)
    },
  )
  it('does not restore a removed filter when the same mode is used again', async () => {
    const h = await savedConversation()
    const [row] = await listSessions(h.db)
    if (!row) throw new Error('missing')
    await chooseMode('[data-filter=conversation]')
    await h.store.deleteSession(row.id)
    await vi.waitFor(() => expect($('[data-testid=sessions-empty]')).toBeTruthy())
    await h.db.sessions.add({ ...row, id: 'next' })
    await h.store.refreshSessions()
    await vi.waitFor(() => expect($('ion-segment[data-testid=mode-filter]').getAttribute('value')).toBe('all'))
  })
  it('rebuilds session dates and search on a time zone change', async () => {
    const original = Intl.DateTimeFormat().resolvedOptions()
    const zone = vi
      .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
      .mockReturnValue({ ...original, timeZone: 'Asia/Tokyo' })
    try {
      const h = await savedConversation()
      await input($('[data-testid=session-search]'), '01/01')
      expect($('[data-session=s1]').textContent).toContain('1970年1月1日')
      await click($('[data-session=s1]'))
      await vi.waitFor(() => expect(top().textContent).toContain('1970年1月1日'))
      zone.mockReturnValue({ ...original, timeZone: 'America/Los_Angeles' })
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.waitFor(() => expect(top().textContent).toContain('1969年12月31日'))
      h.env.nav.pop()
      await settle()
      expect(top().textContent).toContain('条件に合う会話はありません')
      await input($('[data-testid=session-search]'), '12/31')
      expect($('[data-session=s1]').textContent).toContain('1969年12月31日')
    } finally {
      zone.mockRestore()
    }
  })
  it('retains search and mode selection when a refresh needs a retry', async () => {
    const h = await savedConversation()
    await input($('[data-testid=session-search]'), '一致しない名前')
    await chooseMode('[data-filter=conversation]')
    const list = vi.spyOn(storage, 'listSessions').mockRejectedValueOnce(new Error('offline'))
    try {
      await h.store.refreshSessions()
      await settle()
      await click($('[data-testid=sessions-retry]'))
      await vi.waitFor(() =>
        expect($('ion-segment[data-testid=mode-filter]').getAttribute('value')).toBe('mode:conversation'),
      )
      expect(top().textContent).toContain('条件に合う会話はありません')
    } finally {
      list.mockRestore()
    }
  })
  it('shows and searches the same local year, month and day in the list and detail', async () => {
    const h = await savedConversation()
    const at = new Date(2025, 11, 15, 13, 20).getTime()
    await h.db.sessions.update('s1', { startedAt: at, endedAt: at + 1000 })
    await h.store.refreshSessions()
    for (const query of ['2/1', '2月', '2月15日', '2月15', '2月1', '12月1', '5日', '13/40']) {
      await input($('[data-testid=session-search]'), query)
      expect(top().textContent).toContain('条件に合う会話はありません')
    }
    for (const query of ['１２／１５', '12月', '15日', '12月15']) {
      await input($('[data-testid=session-search]'), query)
      expect($('[data-session=s1]').textContent).toContain('2025年12月15日')
    }
    await input($('[data-testid=session-search]'), '１２月１５日')
    expect($('[data-session=s1]').textContent).toContain('2025年12月15日')
    await click($('[data-session=s1]'))
    await vi.waitFor(() => expect(top().textContent).toContain('2025年12月15日'))
  })
  it('matches padded dates and keeps substring matching for names', async () => {
    const h = await savedConversation()
    const at = new Date(2025, 1, 5, 13, 20).getTime()
    await h.db.sessions.update('s1', {
      startedAt: at,
      endedAt: at + 1000,
      title: '11月定例',
      modeName: '12月15日勉強会',
    })
    await h.store.refreshSessions()
    for (const query of ['02月', '05日', '02月05', '０２月０５日', '02/05', '1月', '2月15']) {
      await input($('[data-testid=session-search]'), query)
      expect($('[data-session=s1]').textContent).toContain('2025年2月5日')
    }
  })
  it('does not show a conflict during its own committed rename while refreshing', async () => {
    const h = await openDetail()
    await vi.waitFor(() => expect($('[data-testid=rename]')).toBeTruthy())
    await click($('[data-testid=rename]'))
    await input($('[data-testid=title-input]'), '書き込み')
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    vi.spyOn(h.store, 'refreshSessions').mockImplementationOnce(() => pending)
    try {
      await click($('[data-testid=save-title]'))
      await vi.waitFor(async () => expect((await h.db.sessions.get('s1'))?.title).toBe('書き込み'))
      await appendMinutesIfSaved(h.db, [{ sessionId: 's1', at: 1400, kind: 'topic', text: '追加', answer: '' }])
      await vi.waitFor(() => expect(top().textContent).toContain('議事録（1）'))
      expect(top().textContent).not.toContain('会話名が変更されました')
    } finally {
      release()
    }
    await vi.waitFor(() => expect($('[data-testid=rename]').textContent).toContain('書き込み'))
  })
  it('reports an expired rename without suggesting a retry', async () => {
    const h = await openDetail()
    await vi.waitFor(() => expect($('[data-testid=rename]')).toBeTruthy())
    await click($('[data-testid=rename]'))
    await input($('[data-testid=title-input]'), '変更')
    vi.spyOn(h.store, 'renameSession').mockRejectedValueOnce(new ExpiredScreen())
    await click($('[data-testid=save-title]'))
    expect(h.overlays.toasts.at(-1)?.message).toBe(ExpiredScreen.text)
  })
  const setNav = (key: 'clipboard' | 'share', value: unknown) =>
    Object.defineProperty(navigator, key, { value, configurable: true, writable: true })

  async function selectedPair() {
    const h = await savedConversation([{ from: 1150, to: 1160 }], [], true)
    const original = (await h.db.sessions.get('s1'))!
    await h.db.sessions.add({
      ...original,
      id: 's2',
      title: '港町',
      imported: 'text',
      startedAt: 2001,
      endedAt: 3000,
      gaps: [],
      saveIncomplete: true,
    })
    await h.db.segments.add({ sessionId: 's2', at: 2100, text: '匿名の発言', speaker: 'unknown' })
    await h.db.segments.add({ sessionId: 's2', at: 2200, text: '訂正前', editedText: '訂正後ABC', speaker: 'self' })
    await h.store.refreshSessions()
    await settle()
    await click($('[data-testid=folder-select]'))
    for (const id of ['s1', 's2']) await ion($(`[data-pick=${id}]`), 'ionChange', { checked: true })
    h.overlays.confirm = async () => true
    return h
  }
  it.each(['AbortError', 'DatabaseClosedError'])(
    '§92 clears stale speech and retries initial and later %s',
    async (name) => {
      const h = await selectedPair()
      await click($('[data-testid=merge-join]'))
      await vi.waitFor(() => expect($('[data-merge]')).toBeTruthy())
      const fail = () => {
        throw Object.assign(new Error('private read error'), { name })
      }
      const filter = vi.spyOn(h.db.sessions, 'filter')
      try {
        for (const initial of [true, false]) {
          filter.mockImplementationOnce(fail)
          if (initial) await click($('[data-merge]'))
          else await h.db.sessions.update('s1', { title: '変更後' })
          await vi.waitFor(() => expect(top().textContent).toContain('会話を読み込めませんでした'))
          expect(top().textContent).not.toMatch(/private|こんにちは/)
          expect(top().querySelector('[data-testid=merge-copy]')).toBeNull()
          await click(byText('再試行', 'ion-button'))
          await vi.waitFor(() => expect(top().textContent).toContain('こんにちは'))
        }
        expect(top().textContent).toContain('変更後')
      } finally {
        filter.mockRestore()
      }
    },
  )
  it('§92 abandons a pending split after a failed live read', async () => {
    const h = await selectedPair()
    await click($('[data-testid=merge-join]'))
    await vi.waitFor(() => expect($('[data-merge]')).toBeTruthy())
    await click($('[data-merge]'))
    await vi.waitFor(() => expect($('[data-testid=merge-split]')).toBeTruthy())
    const { wait, release } = pause()
    h.overlays.confirm = () => wait.then(() => true)
    await click($('[data-testid=merge-split]'))
    const filter = vi.spyOn(h.db.sessions, 'filter').mockImplementationOnce(() => {
      throw new DOMException('private', 'AbortError')
    })
    try {
      await h.db.segments.add({ sessionId: 's2', at: 2300, text: '更新', speaker: 'other' })
      await vi.waitFor(() => expect(top().textContent).toContain('会話を読み込めませんでした'))
      expect([...h.db.retentionHolds.values()].sort()).toEqual(['s1', 's2'])
    } finally {
      filter.mockRestore()
      release()
    }
    await settle()
    expect((await h.db.sessions.toArray()).every((s) => !!s.mergeId)).toBe(true)
  })
  it.each(['AbortError', 'DatabaseClosedError'])(
    '§92 hides stale data on %s during export validation',
    async (name) => {
      const h = await selectedPair()
      await click($('[data-testid=merge-join]'))
      await vi.waitFor(() => expect($('[data-merge]')).toBeTruthy())
      await click($('[data-merge]'))
      await vi.waitFor(() => expect($('[data-testid=merge-copy]')).toBeTruthy())
      const writeText = vi.fn(async (_: string) => {})
      setNav('clipboard', { writeText })
      const filter = vi.spyOn(h.db.sessions, 'filter').mockImplementationOnce(() => {
        throw new DOMException('private', name)
      })
      try {
        await click($('[data-testid=merge-copy]'))
        await vi.waitFor(() => expect(top().textContent).toContain('会話を読み込めませんでした'))
        expect(top().textContent).not.toMatch(/private|こんにちは/)
        expect(top().querySelector('[data-testid=merge-copy]')).toBeNull()
        expect(writeText).not.toHaveBeenCalled()
      } finally {
        filter.mockRestore()
      }
      await click(byText('再試行', 'ion-button'))
      await vi.waitFor(() => expect(top().textContent).toContain('こんにちは'))
    },
  )
  it('§92 marks suggested names in the collapsed list and reader only', async () => {
    const h = await selectedPair()
    await h.db.sessions.update('s1', {
      post: { phase: 'done', spent: 2, total: 2, revision: 0, id: 'job', attempts: 1, title: '提出日' },
    })
    await click($('[data-testid=merge-join]'))
    await vi.waitFor(() => expect($('[data-merge]').textContent).toContain('AI案　提出日'))
    expect($('[data-merge]').textContent).not.toContain('AI案　港町')
    await click($('[data-merge]'))
    await vi.waitFor(() => expect(top().textContent).toContain('AI案　提出日'))
    expect(top().textContent).not.toContain('AI案　港町')
    const writeText = vi.fn(async (_: string) => {})
    setNav('clipboard', { writeText })
    await click($('[data-testid=merge-copy]'))
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledOnce())
    expect(writeText.mock.calls[0]?.[0]).not.toMatch(/港町|提出日/)
  })
  it('§92 joins originals, searches corrected text, copies all speech and separates', async () => {
    const h = await selectedPair()
    const writeText = vi.fn(async (_: string) => {})
    setNav('clipboard', { writeText })
    await click($('[data-testid=merge-join]'))
    await vi.waitFor(() => expect($('[data-merge]')).toBeTruthy())
    expect(top().querySelector('[data-session]')).toBeNull()
    expect($('[data-merge]').textContent).toContain('取り込み')
    await input($('[data-testid=session-search]'), '港町')
    expect($('[data-session=s2]').textContent).toContain('結合済み')
    await input($('[data-testid=session-search]'), '')
    await click($('[data-merge]'))
    await vi.waitFor(() => expect(top().textContent).toContain('訂正後ABC'))
    expect([...h.db.retentionHolds.values()].sort()).toEqual(['s1', 's2'])
    await input($('[data-testid=merge-search]'), 'ａｂｃ')
    expect(top().textContent).not.toContain('こんにちは')
    expect(top().textContent).toContain('訂正後ABC')
    await click($('[data-testid=merge-copy]'))
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledOnce())
    const body = writeText.mock.calls[0]?.[0]
    expect(body).toMatch(/こんにちは[\s\S]*録音が途切れました[\s\S]*自分　訂正後ABC/)
    expect(body).toContain('一部を保存できません')
    expect(body).not.toMatch(/港町|訂正前|週末の予定/)
    expect(body).toContain('話者不明（同一人物とは限りません）　匿名の発言')
    await settle()
    setNav('clipboard', {
      writeText: async () => {
        throw new Error()
      },
    })
    await click($('[data-testid=merge-copy]'))
    await vi.waitFor(() => expect(h.overlays.toasts.at(-1)?.message).toBe('コピーできませんでした'))
    await click($('[data-testid=merge-split]'))
    await vi.waitFor(() => expect($('[data-session=s1]')).toBeTruthy())
    expect((await h.db.sessions.toArray()).every((s) => !s.mergeId)).toBe(true)
  })
  it('§92 holds mounted sources across tabs and stops listening when copy hangs', async () => {
    const h = await selectedPair()
    await click($('[data-testid=merge-join]'))
    await vi.waitFor(() => expect($('[data-merge]')).toBeTruthy())
    await click($('[data-merge]'))
    await vi.waitFor(() => expect($('[data-testid=merge-copy]')).toBeTruthy())
    h.env.nav.selectTab('home')
    await settle()
    expect([...h.db.retentionHolds.values()].sort()).toEqual(['s1', 's2'])
    h.env.nav.selectTab('sessions')
    await vi.waitFor(() => expect($('[data-testid=merge-copy]')).toBeTruthy())
    const { wait, release } = pause()
    const writeText = vi.fn(() => wait)
    setNav('clipboard', { writeText })
    const add = vi.spyOn(window, 'addEventListener')
    const remove = vi.spyOn(window, 'removeEventListener')
    try {
      await click($('[data-testid=merge-copy]'))
      await vi.waitFor(() => expect(writeText).toHaveBeenCalledOnce())
      await click($('[data-testid=release-export]'))
      const listener = add.mock.calls.find(([type]) => type === 'pagehide')?.[1]
      expect(listener).toBeTruthy()
      expect(remove).toHaveBeenCalledWith('pagehide', listener)
    } finally {
      release()
      add.mockRestore()
      remove.mockRestore()
    }
  })
  it('§92 abandons joining after leaving the list during confirmation', async () => {
    const h = await selectedPair()
    h.overlays.confirm = async () => {
      h.env.nav.selectTab('home')
      h.env.nav.selectTab('sessions')
      return true
    }
    await click($('[data-testid=merge-join]'))
    await settle()
    expect((await h.db.sessions.toArray()).every((s) => !s.mergeId)).toBe(true)
  })
  it('§92 rejects a changed source while confirming', async () => {
    const h = await selectedPair()
    h.overlays.confirm = async () => {
      await h.db.sessions.update('s2', { title: '変更' })
      return true
    }
    await click($('[data-testid=merge-join]'))
    await vi.waitFor(() => expect($('[data-session=s2]').textContent).toContain('変更'))
    expect((await h.db.sessions.toArray()).every((s) => !s.mergeId)).toBe(true)
  })
  it('§78 distinguishes untitled conversations in the same minute before exporting', async () => {
    const h = await savedConversation()
    const original = (await h.db.sessions.get('s1'))!
    await h.db.sessions.add({ ...original, id: 's2', startedAt: 13000, endedAt: 22000 })
    await h.db.segments.add({ sessionId: 's2', at: 14000, speaker: 'self', text: '二件目' })
    await h.store.refreshSessions()
    await settle()
    const second = $('[data-export-session=s2]')
    expect(second.getAttribute('aria-label')).not.toBe($('[data-export-session=s1]').getAttribute('aria-label'))
    expect(second.getAttribute('aria-label')).toContain(':13')
    expect(second.getAttribute('aria-label')).toContain('長さ 0:09')
    await click(second)
    await vi.waitFor(() => expect(top().textContent).toContain('長さ 0:09'))
    expect(top().textContent).toContain(':13')
  })

  it('§134 shows skipped sharing after an edit with zero calls in the list and detail', async () => {
    const h = await savedConversation()
    await h.db.sessions.update('s1', { previousSharing: 'skipped' })
    await h.store.refreshSessions()
    const notice = '要約は自動共有されていません。'
    await vi.waitFor(() => expect($('[data-session=s1]').textContent).toContain(notice))
    await click($('[data-session=s1]'))
    await vi.waitFor(() => expect(top().querySelector('[data-session=s1]')).toBeNull())
    expect(top().textContent).toContain(notice)
  })

  it('§78 shows processing phases with text and clears the marker when edited', async () => {
    const h = await savedConversation()
    const marker = () => top().querySelector('[data-session=s1] [data-post-phase]')
    expect(marker()).toBeNull()
    for (const phase of ['queued', 'sending', 'done', 'local', 'stopped'] as const) {
      await h.db.sessions.update('s1', { post: { phase, id: 'p', attempts: 1, revision: 0, spent: 1 } })
      await h.store.refreshSessions()
      await vi.waitFor(() => expect(marker()?.getAttribute('data-post-phase')).toBe(phase))
      expect(marker()?.getAttribute('aria-hidden')).toBe('true')
      expect($('[data-session=s1]').textContent).toContain('AI利用 1回')
    }
    await h.db.sessions.update('s1', { post: undefined, postCalls: 1 })
    await h.store.refreshSessions()
    await vi.waitFor(() => expect(marker()).toBeNull())
    expect($('[data-session=s1]').textContent).toContain('編集前')
  })

  it('§78 opens a scoped export from the list with no automatic handoff or cue opt-in', async () => {
    const h = await savedConversation()
    await h.db.cues.add({
      sessionId: 's1',
      kind: 'action',
      at: 1200,
      text: '伏せる回答',
      label: '回答',
      trigger: '',
      quiet: false,
    })
    const writeText = vi.fn(async (_text: string) => {})
    setNav('clipboard', { writeText })
    setNav('share', undefined)
    await click($('[data-export-session=s1]'))
    await vi.waitFor(() => expect($('[data-testid=export-cues]')).toBeTruthy())
    expect(writeText).not.toHaveBeenCalled()
    expect(top().querySelector('[data-testid=detail-tabs]')).toBeNull()
    expect($('[data-testid=make-pdf]')).toBeTruthy()
    expect($('[data-testid=make-docx]')).toBeTruthy()
    await click($('[data-testid=export]'))
    expect(writeText).toHaveBeenCalledOnce()
    expect(writeText.mock.calls[0]?.[0]).toContain('こんにちは')
    expect(writeText.mock.calls[0]?.[0]).not.toContain('伏せる回答')
    h.env.nav.pop()
    await settle()
    expect($('[data-session=s1]')).toBeTruthy()
  })

  it('§78 separates export from folder selection and only exports the chosen conversation', async () => {
    const h = await savedConversation()
    const original = (await h.db.sessions.get('s1'))!
    await h.db.sessions.add({ ...original, id: 's2', title: '別の会話' })
    await h.db.segments.add({ sessionId: 's2', at: 1150, speaker: 'self', text: '選んだ本文' })
    await h.env.store.changeFolder({ type: 'save', before: null, name: '予定' })
    await h.store.refreshSessions()
    await settle()
    expect(top().querySelectorAll('[data-export-session]')).toHaveLength(2)
    await click($('[data-testid=folder-select]'))
    expect(top().querySelector('[data-export-session]')).toBeNull()
    await click(byText('キャンセル', 'ion-button'))
    const writeText = vi.fn(async (_text: string) => {})
    setNav('clipboard', { writeText })
    setNav('share', undefined)
    await click($('[data-export-session=s2]'))
    await vi.waitFor(() => expect(top().textContent).toContain('別の会話'))
    await click($('[data-testid=export]'))
    expect(writeText.mock.calls[0]?.[0]).toContain('選んだ本文')
    expect(writeText.mock.calls[0]?.[0]).not.toContain('こんにちは')
    expect(writeText.mock.calls[0]?.[0]).not.toContain('別の会話')
  })

  it('§78 refuses a pending handoff after the selected session disappears', async () => {
    const h = await savedConversation()
    await click($('[data-export-session=s1]'))
    await vi.waitFor(() => expect($('[data-testid=export]')).toBeTruthy())
    const send = vi.fn()
    setNav('share', send)
    const gate = pause()
    const choose = vi.spyOn(h.overlays, 'choose').mockReturnValueOnce(gate.wait.then(() => 'share'))
    try {
      await click($('[data-testid=export]'))
      expect(choose).toHaveBeenCalledOnce()
      await h.store.deleteSession('s1')
      await vi.waitFor(() => expect(top().textContent).toContain('見つかりません'))
    } finally {
      gate.release()
      await settle()
    }
    expect(send).not.toHaveBeenCalled()
  })

  it.each([true, false])('§64 copies only the saved code with feedback (success %s)', async (ok) => {
    const h = await savedConversation()
    const code = 'if x:\n    y = a | b'
    await h.db.cues.add({
      sessionId: 's1',
      kind: 'action',
      at: 1200,
      text: '説明',
      code,
      label: '回答',
      trigger: '',
      quiet: false,
    })
    await click($('[data-session]'))
    await vi.waitFor(() => expect($('[data-testid=detail-tabs]')).toBeTruthy())
    await ion($('[data-testid=detail-tabs]'), 'ionChange', { value: 'cues' })
    const writeText = vi.fn(async () => {
      if (!ok) throw new Error('private detail')
    })
    setNav('clipboard', { writeText })
    await click($('[data-testid=copy-code]'))
    expect(writeText).toHaveBeenCalledWith(code)
    expect($('[data-testid=detail-cues]').textContent).toContain(ok ? 'コピーしました' : 'コードを選択')
    expect(document.body.textContent).not.toContain('private detail')
  })
  it.each([undefined, null, -1, 'bad'])('I-147: never renders a broken saved count of %s', async (invalid) => {
    const h = await savedConversation()
    await h.db.sessions.update('s1', { llmCalls: invalid as number })
    await click($('[data-session]'))
    await vi.waitFor(() => expect($('[data-testid=session-cost]')).toBeTruthy())
    expect($('[data-testid=session-cost]').textContent).toBe('確認できません（回数不明）')
  })

  it.each([
    [2, 0],
    [0, 0],
    [4, null],
  ] as const)(
    'I-147 a saved session with %i calls and cost %s stays unpriced in the list, detail and copy',
    async (llmCalls, costUsd) => {
      const h = await savedConversation()
      await h.db.sessions.update('s1', { llmCalls, costUsd })
      await h.store.refreshSessions()
      await settle()
      expect.soft($('[data-session]').textContent).toContain('AI費用 確認できません')
      await click($('[data-session]'))
      await vi.waitFor(() => expect($('[data-testid=session-cost]')).toBeTruthy())
      expect.soft($('[data-testid=session-cost]').textContent).toBe(`確認できません（${llmCalls}回）`)
      const writeText = vi.fn(async (_text: string) => {})
      setNav('share', undefined)
      setNav('clipboard', { writeText })
      await click($('[data-testid=export]'))
      expect(writeText).toHaveBeenCalledWith(expect.stringContaining('AI費用: 確認できません'))
    },
  )

  function pause() {
    let release!: () => void
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    return { wait, release }
  }

  function expectReadError() {
    expect($('[role=alert]').textContent).toContain('会話を読み込めませんでした。')
    expect(top().textContent).not.toMatch(/private|こんにちは|週末の予定|見つかりません/)
    expect(
      top().querySelector('[data-testid=export], [data-testid=delete-session], [data-testid=detail-tabs]'),
    ).toBeNull()
    expect($('ion-back-button')).toBeTruthy()
    expect($('[data-testid=detail-retry]').textContent).toBe('再試行')
  }

  it.each(['Error', 'DatabaseClosedError', 'AbortError'])(
    'recover after an initial %s and keep watching minutes',
    async (name) => {
      const h = await savedConversation()
      const failure = Object.assign(new Error('private read detail'), { name })
      const get = vi.spyOn(h.db.sessions, 'get').mockRejectedValueOnce(failure).mockRejectedValueOnce(failure)
      const item = $('[data-session]')
      item.click()
      expect(top().textContent).toContain('会話を読み込んでいます…')
      await vi.waitFor(expectReadError)
      await click($('[data-testid=detail-retry]'))
      await vi.waitFor(expectReadError)
      expect(get).toHaveBeenCalledTimes(2)
      await click($('[data-testid=detail-retry]'))
      await vi.waitFor(() => expect(top().textContent).toContain('こんにちは'))
      expect(get).toHaveBeenCalledTimes(3)
      await ion($('[data-testid=detail-tabs]'), 'ionChange', { value: 'minutes' })
      await h.db.minutes.add({ sessionId: 's1', at: 1900, kind: 'todo', text: '資料を送る', answer: '' })
      await vi.waitFor(() => expect(top().textContent).toContain('資料を送る'))
      expect(get).toHaveBeenCalledTimes(4)
    },
  )

  it.each(['copy', 'share', 'delete'])('a live read failure cancels pending %s even after retry', async (action) => {
    const h = await openDetail([], [], true)
    await ion($('[data-testid=detail-tabs]'), 'ionChange', { value: 'minutes' })
    expect(top().textContent).toContain('週末の予定')
    const { wait, release } = pause()
    const send = vi.fn()
    setNav('share', send)
    setNav('clipboard', { writeText: send })
    const choose = vi.spyOn(h.overlays, 'choose').mockReturnValueOnce(wait.then(() => action))
    const confirm = vi.spyOn(h.overlays, 'confirm').mockReturnValueOnce(wait.then(() => true))
    const remove = vi.spyOn(h.store, 'deleteSession')
    await click($(action === 'delete' ? '[data-testid=delete-session]' : '[data-testid=export]'))
    expect(action === 'delete' ? confirm : choose).toHaveBeenCalledOnce()
    const get = vi.spyOn(h.db.sessions, 'get').mockRejectedValueOnce(new Error('private details'))
    await h.db.minutes.add({ sessionId: 's1', at: 1500, kind: 'topic', text: '図書館', answer: '' })
    await vi.waitFor(expectReadError)
    await h.db.minutes.add({ sessionId: 's1', at: 1900, kind: 'todo', text: '資料を送る', answer: '' })
    await settle()
    expect(get).toHaveBeenCalledOnce()
    expectReadError()
    await click($('[data-testid=detail-retry]'))
    await vi.waitFor(() => expect($('[data-testid=minute-list]').textContent).toContain('資料を送る'))
    release()
    await settle()
    expect(send).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
    expect(h.overlays.toasts).toEqual([
      {
        message:
          action === 'delete'
            ? '会話の状態が変わったため、削除を中止しました。'
            : '会話の状態が変わったため、書き出しを中止しました。',
        tone: 'danger',
      },
    ])
    setNav('share', undefined)
  })

  it.each([true, false])('failed read while the delete dialog is open, confirmation = %s', async (yes) => {
    const h = await openDetail()
    const { wait, release } = pause()
    h.overlays.confirm = () => wait.then(() => yes)
    await click($('[data-testid=delete-session]'))
    vi.spyOn(h.db.sessions, 'get').mockRejectedValueOnce(new Error('private read failure'))
    await h.db.minutes.add({ sessionId: 's1', at: 1800, kind: 'topic', text: '図書館', answer: '' })
    await vi.waitFor(expectReadError)
    release()
    await settle()
    expect(await h.db.sessions.count()).toBe(1)
    expect(h.overlays.toasts.map((t) => t.message)).toEqual(
      yes ? ['会話の状態が変わったため、削除を中止しました。'] : [],
    )
  })

  it('confirming a stale deletion still explains the cancellation after a tab change behind the dialog', async () => {
    const h = await openDetail()
    const { wait, release } = pause()
    h.overlays.confirm = () => wait.then(() => true)
    await click($('[data-testid=delete-session]'))
    vi.spyOn(h.db.sessions, 'get').mockRejectedValueOnce(new Error('private read failure'))
    await h.db.minutes.add({ sessionId: 's1', at: 1800, kind: 'topic', text: '図書館', answer: '' })
    await vi.waitFor(expectReadError)
    h.env.nav.selectTab('home')
    await settle()
    const home = top()
    release()
    await settle()
    expect(top()).toBe(home)
    expect(await h.db.sessions.count()).toBe(1)
    expect(h.overlays.toasts).toEqual([{ message: '会話の状態が変わったため、削除を中止しました。', tone: 'danger' }])
  })

  it.each(['refresh', 'failed', 'preparing'])('notifies about interrupted document export on %s', async (reason) => {
    const h = await openDetail()
    let reject!: (e: Error) => void
    let resolve!: () => void
    const promise = new Promise<void>((ok, fail) => {
      resolve = ok
      reject = fail
    })
    const handoff = { promise, resolve, reject }
    const share = vi.fn(() => handoff.promise)
    vi.stubGlobal('navigator', { share, canShare: () => true })
    const terminate = vi.fn()
    vi.stubGlobal(
      'Worker',
      class {
        terminate = terminate
        onmessage?: (e: { data: Blob }) => void
        postMessage() {
          if (reason !== 'preparing') this.onmessage?.({ data: new Blob(['pdf']) })
        }
      },
    )
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test')
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    try {
      await click($('[data-testid=make-pdf]'))
      if (reason !== 'preparing') {
        await click($('[data-testid=share-file]'))
        expect(
          $('ion-button[download]').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })),
        ).toBe(false)
        window.dispatchEvent(new Event('pagehide'))
        await settle()
        expect(revoke).not.toHaveBeenCalled()
      }
      if (reason === 'failed') vi.spyOn(h.db.sessions, 'get').mockRejectedValueOnce(new Error('private'))
      await h.db.minutes.add({ sessionId: 's1', at: 1900, kind: 'todo', text: '連絡', answer: '' })
      if (reason === 'preparing') {
        await vi.waitFor(() => expect(terminate).toHaveBeenCalled())
        expect(h.overlays.toasts.at(-1)?.message).toContain('作成し直してください')
      } else {
        await vi.waitFor(() => expect(revoke).toHaveBeenCalled())
        handoff.reject(new DOMException('private', 'NotAllowedError'))
        await settle()
        expect(h.overlays.toasts.at(-1)?.message).toBe(EXPORT_ERROR.share)
      }
    } finally {
      handoff.resolve()
      vi.unstubAllGlobals()
      create.mockRestore()
      revoke.mockRestore()
    }
  })
  it.each(['pdf', 'docx'])(
    'retains %s during speech mark and action updates but invalidates it on speech correction',
    async (format) => {
      const h = await openDetail([], [], true)
      await h.db.minutes.add({ sessionId: 's1', at: 1800, kind: 'todo', text: '提出', answer: '' })
      await ion($('[data-testid=detail-tabs]'), 'ionChange', { value: 'minutes' })
      await vi.waitFor(() => expect($('[data-action=done]')).toBeTruthy())
      const terminate = vi.fn()
      let finish!: () => void
      vi.stubGlobal(
        'Worker',
        class {
          terminate = terminate
          onmessage?: (e: { data: Blob }) => void
          postMessage() {
            finish = () => this.onmessage?.({ data: new Blob(['document']) })
          }
        },
      )
      const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:temp')
      const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
      try {
        await click($('[data-testid=speech-marks]'))
        await click($('[data-testid=make-' + format + ']'))
        await click($('[data-testid=mark-出来事]'))
        await vi.waitFor(() => expect($('[data-testid=mark-出来事]').textContent).toContain('から外す'))
        await click($('[data-action=done]'))
        await vi.waitFor(() => expect($('[data-action=reopen]')).toBeTruthy())
        expect(terminate).not.toHaveBeenCalled()
        finish()
        await settle()
        await click($('[data-testid=mark-出来事]'))
        await vi.waitFor(() => expect($('[data-testid=mark-出来事]').textContent).toContain('に追加'))
        await click($('[data-action=promote]'))
        await vi.waitFor(() => expect(top().textContent).toContain('追加済み'))
        expect(revoke).not.toHaveBeenCalled()
        expect($('ion-button[download]')).toBeTruthy()
        await h.db.sessions.update('s1', { transcriptRevision: 1 })
        await vi.waitFor(() => expect(revoke).toHaveBeenCalled())
      } finally {
        vi.unstubAllGlobals()
        create.mockRestore()
        revoke.mockRestore()
      }
    },
  )
  it.each(['release', 'error', 'background', 'hidden'])('stops a document worker on %s', async (reason) => {
    const h = await openDetail()
    const terminate = vi.fn()
    let error = () => {}
    vi.stubGlobal(
      'Worker',
      class {
        terminate = terminate
        postMessage() {}
        set onerror(cb: () => void) {
          error = cb
        }
      },
    )
    try {
      await click($('[data-testid=make-pdf]'))
      if (reason === 'background' || reason === 'hidden') {
        if (reason === 'hidden') {
          const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
          try {
            document.dispatchEvent(new Event('visibilitychange'))
            expect(terminate).not.toHaveBeenCalled()
            hidden.mockReturnValue(true)
            document.dispatchEvent(new Event('visibilitychange'))
          } finally {
            hidden.mockRestore()
          }
        } else window.dispatchEvent(new Event('pagehide'))
        await settle()
        expect(top().querySelector('.hint[role=status]')?.textContent).toContain('画面を離れたため')
      } else if (reason === 'release') {
        h.overlays.confirmAnswers.push(true)
        await click($('[data-testid=release-export]'))
      } else {
        error()
        await settle()
        expect(h.overlays.toasts.at(-1)?.message).toContain('作成できません')
      }
      expect(terminate).toHaveBeenCalledOnce()
      expect(disabled($('[data-testid=export]'))).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })
  it('prepares only formatted sections, consumes cue opt-in and discards stale downloads', async () => {
    const h = await openDetail([], [], true)
    await h.db.sessions.update('s1', { title: 'ローカル名' })
    await h.db.cues.add({
      sessionId: 's1',
      at: 1234,
      kind: 'summary',
      label: '要約',
      text: '要約例',
      trigger: '引用例',
      quiet: false,
    })
    await vi.waitFor(() => expect($('[data-testid=export-cues]')).toBeTruthy())
    const post = vi.fn(),
      terminate = vi.fn(),
      share = vi.fn()
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test')
    let finish: (value: Blob | null) => void = () => {}
    vi.stubGlobal(
      'Worker',
      class {
        postMessage = post
        terminate = terminate
        set onmessage(cb: (e: { data: Blob | null }) => void) {
          finish = (value) => cb({ data: value })
        }
      },
    )
    vi.stubGlobal('navigator', { share, canShare: () => true })
    try {
      const pdf = () => click($('[data-testid=make-pdf]'))
      await pdf()
      expect(disabled($('[data-testid=export]'))).toBe(true)
      const json = JSON.stringify(post.mock.calls[0])
      expect(json).toContain('週末の予定')
      expect(json).toContain('こんにちは')
      expect(json).not.toMatch(/引用例|要約例|ローカル名|prepNote/)
      finish(null)
      await settle()
      expect(h.overlays.toasts.at(-1)?.message).toContain('作成できません')
      await ion($('[data-testid=export-cues]'), 'ionChange', { checked: true })
      await click($('[data-testid=make-docx]'))
      expect(JSON.stringify(post.mock.calls[1])).toContain('引用例')
      expect(post.mock.calls[1]?.[0].format).toBe('docx')
      finish(new Blob(['data']))
      await settle()
      expect(share).not.toHaveBeenCalled()
      const link = $('ion-button[download]')
      expect(link.getAttribute('target')).toBe('_blank')
      const save = () => link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      const busy = h.controller.holdStarts()
      expect(save()).toBe(false)
      const state = h.controller.getState()
      const getState = vi.spyOn(h.controller, 'getState').mockReturnValue({ ...state, micCloseError: true })
      try {
        expect(save()).toBe(false)
        expect(h.overlays.toasts.at(-1)?.message).toContain('マイクを閉じ直して')
      } finally {
        getState.mockRestore()
      }
      busy?.()
      expect(save()).toBe(true)
      expect(save()).toBe(true)
      expect($('ion-button[download]').getAttribute('download')).toBe('conversation.docx')
      await click($('[data-testid=share-file]'))
      expect(share).toHaveBeenCalledOnce()
      share.mockRejectedValueOnce(new DOMException('private', 'AbortError'))
      const notices = h.overlays.toasts.length
      await click($('[data-testid=share-file]'))
      expect(h.overlays.toasts).toHaveLength(notices)
      await h.db.minutes.add({ sessionId: 's1', at: 1900, kind: 'todo', text: '連絡', answer: '' })
      await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:test'))
      expect(top().querySelector('ion-button[download]')).toBeNull()
      expect(h.overlays.toasts.at(-1)?.message).toContain('破棄しました')
      await pdf()
      expect(JSON.stringify(post.mock.calls[2])).not.toContain('引用例')
      expect(JSON.stringify(post.mock.calls[2])).toContain('連絡')
      h.env.nav.selectTab('home')
      await settle()
      expect(terminate).toHaveBeenCalledTimes(3)
      finish(new Blob(['stale']))
      expect(create).toHaveBeenCalledOnce()
    } finally {
      vi.unstubAllGlobals()
      revoke.mockRestore()
      create.mockRestore()
    }
  })
  it.each(['missing', 'copy', 'share', 'abort', 'reopen', 'retry'])(
    'drops summary export opt-in after %s',
    async (reason) => {
      const h = await openDetail()
      await h.db.cues.add({
        sessionId: 's1',
        at: 1234,
        kind: 'summary',
        label: '要約',
        text: '要約例',
        trigger: '引用例',
        quiet: false,
      })
      const toggle = '[data-testid=export-cues]'
      await vi.waitFor(() => expect($(toggle)).toBeTruthy())
      await ion($(toggle), 'ionChange', { checked: true })
      const send = () => click($('[data-testid=export]'))
      setNav('share', undefined)
      if (reason === 'reopen') {
        h.env.nav.pop()
        await settle()
        await click($('[data-session]'))
      } else if (reason === 'retry') {
        vi.spyOn(h.db.sessions, 'get').mockRejectedValueOnce(new Error('private'))
        await h.db.minutes.add({ sessionId: 's1', at: 1900, kind: 'topic', text: '追加', answer: '' })
        await vi.waitFor(expectReadError)
        await click($('[data-testid=detail-retry]'))
      } else {
        const fail = vi.fn(async () => {
          throw new DOMException('private', reason === 'abort' ? 'AbortError' : 'NotAllowedError')
        })
        setNav('clipboard', reason === 'missing' ? undefined : { writeText: fail })
        if (reason === 'share' || reason === 'abort') {
          setNav('share', fail)
          h.overlays.chooseAnswers.push('share')
        }
        await send()
        if (reason !== 'missing') expect(fail).toHaveBeenCalledOnce()
        setNav('share', undefined)
      }
      await vi.waitFor(() => expect($(toggle)).toBeTruthy())
      const writeText = vi.fn()
      setNav('clipboard', { writeText })
      await send()
      expect(writeText).toHaveBeenCalledWith(expect.not.stringContaining('要約例'))
      await ion($(toggle), 'ionChange', { checked: true })
      await send()
      expect(writeText.mock.calls[1]?.[0]).toContain('要約例')
    },
  )
  it.each(['failed', 'loading', 'missing', 'empty'])(
    'allows confirmed release without a readable conversation: %s',
    async (state) => {
      const h = await openDetail()
      const pending = pause()
      const loading = pause()
      setNav('share', undefined)
      setNav('clipboard', { writeText: () => pending.wait })
      await click($('[data-testid=export]'))
      try {
        if (state === 'failed' || state === 'loading') {
          const get = vi.spyOn(h.db.sessions, 'get').mockRejectedValueOnce(new Error('private'))
          await h.db.minutes.add({ sessionId: 's1', at: 1800, kind: 'topic', text: '図書館', answer: '' })
          await vi.waitFor(expectReadError)
          if (state === 'loading')
            vi.spyOn(storage, 'sessionDetail').mockImplementationOnce(() => loading.wait.then(() => null))
          else get.mockRejectedValueOnce(new Error('private'))
          await click($('[data-testid=detail-retry]'))
          if (state === 'failed') await vi.waitFor(expectReadError)
          else expect(top().textContent).toContain('読み込んでいます')
        } else {
          await h.store.deleteSession('s1')
          await vi.waitFor(() => expect(top().textContent).toContain('見つかりません'))
          if (state === 'empty') {
            h.env.nav.pop()
            await vi.waitFor(() => expect($('[data-testid=sessions-empty]')).toBeTruthy())
          }
        }
        expect(top().textContent).toContain('コピー中です')
        const stop = () => click($('[data-testid=release-export]'))
        h.overlays.confirmAnswers.push(false, true)
        await stop()
        expect(top().querySelectorAll('[data-testid=release-export]')).toHaveLength(1)
        await stop()
        expect(top().querySelector('[data-testid=release-export]')).toBeNull()
      } finally {
        loading.release()
        pending.release()
        await settle()
      }
      expect(h.overlays.toasts).toHaveLength(0)
    },
  )
  it('guards repeated release taps, rejected confirmation and a newer export', async () => {
    const h = await openDetail()
    const first = pause(),
      second = pause(),
      dialog = pause()
    const confirm = vi
      .spyOn(h.overlays, 'confirm')
      .mockRejectedValueOnce(new Error('private'))
      .mockReturnValueOnce(dialog.wait.then(() => true))
    setNav('share', undefined)
    setNav('clipboard', { writeText: vi.fn().mockReturnValueOnce(first.wait).mockReturnValueOnce(second.wait) })
    const send = () => click($('[data-testid=export]'))
    const stop = () => click($('[data-testid=release-export]'))
    try {
      await send()
      await stop()
      expect(h.overlays.toasts.at(-1)?.message).toBe('待機の解除を確認できませんでした。もう一度お試しください。')
      await stop()
      await stop()
      expect(confirm).toHaveBeenCalledTimes(2)
      first.release()
      await settle()
      await send()
      dialog.release()
      await settle()
      expect($('[data-testid=release-export]')).toBeTruthy()
    } finally {
      first.release()
      second.release()
      dialog.release()
      await settle()
    }
  })
  it('serializes clipboard writes across reopened pages and suppresses stale success', async () => {
    const h = await openDetail()
    const { wait, release } = pause()
    const writeText = vi.fn().mockReturnValueOnce(wait)
    setNav('share', undefined)
    setNav('clipboard', { writeText })
    const send = () => click($('[data-testid=export]'))
    await send()
    expect(top().textContent).toContain('端末から応答が戻らない場合')
    h.env.nav.pop()
    await settle()
    await click($('[data-session]'))
    await vi.waitFor(() => expect($('[data-testid=export]')).toBeTruthy())
    await send()
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(top().textContent).toContain('コピー中です')
    expect($('[data-testid=export]').hasAttribute('disabled')).toBe(true)
    release()
    await settle()
    expect(h.overlays.toasts).toHaveLength(0)
    await send()
    expect(writeText).toHaveBeenCalledTimes(2)
    expect(h.overlays.toasts.at(-1)?.message).toBe('コピーしました')
  })
  it.each(['copy', 'share', 'choose'])(
    'releases a stalled %s only on confirmation and ignores its late result',
    async (kind) => {
      const h = await openDetail()
      const first = pause(),
        second = pause()
      const send = () => click($('[data-testid=export]'))
      const stop = () => click($('[data-testid=release-export]'))
      const platform = vi.fn(() => second.wait)
      if (kind !== 'choose') platform.mockReturnValueOnce(first.wait)
      setNav('clipboard', { writeText: platform })
      setNav('share', kind === 'copy' ? undefined : platform)
      if (kind === 'choose') vi.spyOn(h.overlays, 'choose').mockReturnValueOnce(first.wait.then(() => 'share'))
      h.overlays.chooseAnswers.push('share', 'share')
      h.overlays.confirmAnswers.push(false, true)
      await send()
      expect(top().textContent).toContain(
        kind === 'choose' ? '書き出し方法を選択中' : kind === 'copy' ? 'コピー中' : '共有中',
      )
      await stop()
      expect($('[data-testid=release-export]')).toBeTruthy()
      await stop()
      expect(top().querySelector('[data-testid=release-export]')).toBeNull()
      const count = kind === 'choose' ? 0 : 1
      expect(platform).toHaveBeenCalledTimes(count)
      await send()
      first.release()
      await settle()
      expect(h.overlays.toasts).toHaveLength(0)
      expect($('[data-testid=release-export]')).toBeTruthy()
      await send()
      expect(platform).toHaveBeenCalledTimes(count + 1)
      second.release()
      await settle()
      expect(top().querySelector('[data-testid=release-export]')).toBeNull()
      setNav('share', undefined)
    },
  )
  it.each(['tab', 'expired', 'back', 'read'])(
    'checks the originating screen after platform settlement: %s',
    async (reason) => {
      const h = await openDetail()
      const { wait, release } = pause()
      const fail = () =>
        wait.then(() => {
          throw new Error('private')
        })
      setNav('share', reason === 'tab' ? fail : undefined)
      h.overlays.chooseAnswers.push('share')
      setNav('clipboard', { writeText: reason === 'read' ? () => wait : fail })
      await click($('[data-testid=export]'))
      if (reason === 'tab') h.env.nav.selectTab('home')
      if (reason === 'expired') vi.spyOn(h.env.store, 'active').mockReturnValue(false)
      if (reason === 'back') h.env.nav.pop()
      if (reason === 'read') {
        vi.spyOn(h.db.sessions, 'get').mockRejectedValueOnce(new Error('private'))
        await h.db.minutes.add({ sessionId: 's1', at: 1900, kind: 'topic', text: '追加', answer: '' })
        await vi.waitFor(expectReadError)
      }
      release()
      await settle()
      expect(h.overlays.toasts.map((t) => t.message)).toEqual(reason === 'read' ? ['コピーしました'] : [])
      setNav('share', undefined)
    },
  )
  it('exports nonblank cues and their triggers only once when explicitly selected', async () => {
    const h = await openDetail([], [], true)
    const toggle = '[data-testid=export-cues]'
    expect(top().querySelector(toggle)).toBeNull()
    const row = {
      sessionId: 's1',
      at: 1234,
      kind: 'action' as const,
      label: '回答',
      text: '  ',
      trigger: '不要な引用',
      quiet: false,
    }
    await h.db.cues.add({ ...row })
    await vi.waitFor(() => expect(top().textContent).toContain('キュー（1）'))
    expect(top().querySelector(toggle)).toBeNull()
    await h.db.cues.add({ ...row, text: '回答例', trigger: '引用例' })
    await vi.waitFor(() => expect($(toggle)).toBeTruthy())
    const writeText = vi.fn(async (_text: string) => {})
    setNav('share', undefined)
    setNav('clipboard', { writeText })
    const send = () => click($('[data-testid=export]'))
    await send()
    await ion($(toggle), 'ionChange', { checked: true })
    await send()
    await send()
    expect(writeText).toHaveBeenCalledTimes(3)
    for (const [i, [text]] of writeText.mock.calls.entries()) {
      expect(text).toContain('こんにちは')
      expect(text).toContain('週末の予定')
      expect(text.match(/誤りが含まれる場合があります/g)).toHaveLength(1)
      expect(text).not.toContain('不要な引用')
      if (i === 1) expect(text).toMatch(/■ キュー[\s\S]*回答例[\s\S]*引用例/)
      else expect(text).not.toMatch(/■ キュー|回答例|引用例/)
    }
    expect(await h.db.usage.count()).toBe(0)
  })
  it('locks a pending share and clears the cue choice on cancellation', async () => {
    const h = await openDetail()
    await h.db.cues.add({
      sessionId: 's1',
      at: 1234,
      kind: 'cue',
      label: '回答',
      text: '回答例',
      trigger: '引用例',
      quiet: false,
    })
    const toggle = '[data-testid=export-cues]'
    await vi.waitFor(() => expect($(toggle)).toBeTruthy())
    const { wait, release } = pause()
    const share = vi.fn()
    setNav('share', share)
    const choose = vi.spyOn(h.overlays, 'choose').mockImplementationOnce(() => wait.then(() => null))
    await ion($(toggle), 'ionChange', { checked: true })
    const send = () => click($('[data-testid=export]'))
    await send()
    await send()
    expect(choose).toHaveBeenCalledTimes(1)
    release()
    await settle()
    h.overlays.chooseAnswers.push('share', 'share')
    await send()
    expect(share.mock.calls[0]?.[0].text).not.toContain('回答例')
    await ion($(toggle), 'ionChange', { checked: true })
    await send()
    expect(share.mock.calls[1]?.[0].text).toContain('回答例')
    setNav('share', undefined)
  })
  it('export uses minutes that arrived while the choice was open', async () => {
    const h = await openDetail()
    const { wait, release } = pause()
    const send = vi.fn()
    setNav('share', send)
    h.overlays.choose = () => wait.then(() => 'share')
    await click($('[data-testid=export]'))
    await h.db.minutes.add({ sessionId: 's1', at: 1900, kind: 'todo', text: '資料を送る', answer: '' })
    await vi.waitFor(() => expect(top().textContent).toContain('議事録（1）'))
    release()
    await settle()
    expect(send).toHaveBeenCalledExactlyOnceWith({ title: '会話', text: expect.stringContaining('資料を送る') })
    setNav('share', undefined)
  })

  it.each(['gone', 'back'])('drops a share choice after the conversation is unavailable (%s)', async (reason) => {
    const h = await openDetail()
    const { wait, release } = pause()
    const send = vi.fn()
    setNav('share', send)
    h.overlays.choose = () => wait.then(() => 'share')
    await click($('[data-testid=export]'))
    if (reason === 'gone') {
      await h.store.deleteSession('s1')
      await vi.waitFor(() => expect(top().textContent).toContain('この会話は見つかりません。'))
      expect(top().querySelector('[role=alert], [data-testid=detail-retry]')).toBeNull()
    } else {
      h.env.nav.pop()
    }
    release()
    await settle()
    expect(send).not.toHaveBeenCalled()
    expect(h.overlays.toasts.map((t) => t.message)).toEqual(
      reason === 'gone' ? ['会話の状態が変わったため、書き出しを中止しました。'] : [],
    )
    setNav('share', undefined)
  })

  it('a late delete completion cannot pop another conversation', async () => {
    const h = await openDetail()
    const { wait, release } = pause()
    vi.spyOn(h.store, 'deleteSession').mockReturnValueOnce(wait)
    await click($('[data-testid=delete-session]'))
    h.env.nav.pop()
    await click($('[data-session]'))
    const reopened = top()
    release()
    await settle()
    expect(top()).toBe(reopened)
  })

  it('a retry on the same page still returns to the list when a confirmed delete finishes', async () => {
    const h = await openDetail()
    const { wait, release } = pause()
    const remove = h.store.deleteSession.bind(h.store)
    vi.spyOn(h.store, 'deleteSession').mockImplementationOnce(async (id) => {
      await wait
      await remove(id)
    })
    await click($('[data-testid=delete-session]'))
    vi.spyOn(h.db.sessions, 'get').mockRejectedValueOnce(new Error('private read failure'))
    await h.db.minutes.add({ sessionId: 's1', at: 1800, kind: 'topic', text: '図書館', answer: '' })
    await vi.waitFor(expectReadError)
    await click($('[data-testid=detail-retry]'))
    await vi.waitFor(() => expect(top().textContent).toContain('こんにちは'))
    release()
    await vi.waitFor(() => expect(h.overlays.toasts.at(-1)?.message).toBe('削除しました'))
    await settle()
    expect($('[data-testid=sessions-empty]')).toBeTruthy()
  })

  it('a delete completion goes back only in 会話 if the user switched tabs', async () => {
    const h = await openDetail()
    const { wait, release } = pause()
    const remove = h.store.deleteSession.bind(h.store)
    vi.spyOn(h.store, 'deleteSession').mockImplementationOnce(async (id) => {
      await wait
      await remove(id)
    })
    await click($('[data-testid=delete-session]'))
    h.env.nav.selectTab('settings')
    h.env.nav.push(<div>別の画面</div>)
    await settle()
    const other = top()
    release()
    await vi.waitFor(() => expect(h.overlays.toasts.at(-1)?.message).toBe('削除しました'))
    expect(top()).toBe(other)
    h.env.nav.selectTab('sessions')
    await settle()
    expect($('[data-testid=sessions-empty]')).toBeTruthy()
  })

  it('list refresh failure offers retry without stale sessions or raw errors', async () => {
    const h = await savedConversation()
    vi.spyOn(h.db.sessions, 'orderBy').mockImplementationOnce(() => {
      throw new Error('private list failure')
    })
    await h.store.refreshSessions()
    await settle()
    expect($('[role=alert]').textContent).toContain('会話の一覧を読み込めませんでした。')
    expect(top().textContent).not.toContain('private')
    expect(top().querySelector('[data-session], [data-testid=sessions-empty]')).toBeNull()
    await click($('[data-testid=sessions-retry]'))
    await vi.waitFor(() => expect($('[data-session=s1]')).toBeTruthy())
    expect(top().querySelector('[role=alert]')).toBeNull()
  })

  it('a failed deletion keeps the conversation and reports a fixed message', async () => {
    const h = await openDetail()
    vi.spyOn(h.db.sessions, 'delete').mockRejectedValueOnce(new Error('private delete failure'))
    const before = h.overlays.toasts.length
    await click($('[data-testid=delete-session]'))
    await vi.waitFor(() => expect(h.overlays.toasts.length).toBeGreaterThan(before))
    expect(await h.db.sessions.count()).toBe(1)
    expect(await h.db.segments.count()).toBe(1)
    expect(h.overlays.toasts.slice(before)).toEqual([{ message: '会話を削除できませんでした。', tone: 'danger' }])
    expect($('[data-testid=detail-transcript]').textContent).toContain('こんにちは')
    await click($('[data-testid=delete-session]'))
    await vi.waitFor(() => expect($('[data-testid=sessions-empty]')).toBeTruthy())
  })
  it('a list read failure after deletion cannot undo the deletion or expose an error', async () => {
    const h = await openDetail()
    vi.spyOn(h.db.sessions, 'orderBy').mockImplementationOnce(() => {
      throw new Error('private read failure')
    })
    await click($('[data-testid=delete-session]'))
    await vi.waitFor(() => expect(h.overlays.toasts.at(-1)?.message).toBe('削除しました'))
    expect(await h.db.sessions.count()).toBe(0)
    expect($('[role=alert]').textContent).toContain('会話の一覧を読み込めませんでした。')
    expect(top().querySelector('[data-session], [data-testid=sessions-empty]')).toBeNull()
    expect(h.store.get().sessions).toBeNull()
    await click($('[data-testid=sessions-retry]'))
    await vi.waitFor(() => expect($('[data-testid=sessions-empty]')).toBeTruthy())
  })

  it.each(['one', 'all'])('an old session list cannot put a deleted row back (%s)', async (scope) => {
    const h = await savedConversation()
    const old = await listSessions(h.db)
    expect(old).toHaveLength(1)
    const { wait, release } = pause()
    const read = vi.spyOn(storage, 'listSessions').mockReturnValueOnce(wait.then(() => old))
    try {
      const pending = h.store.refreshSessions()
      expect(read).toHaveBeenCalledOnce()
      if (scope === 'all') await h.store.deleteAll()
      else await h.store.deleteSession('s1')
      expect(h.store.get().sessions).toEqual([])
      release()
      await pending
      expect(h.store.get().sessions).toEqual([])
    } finally {
      read.mockRestore()
    }
  })

  it('a delayed failure cannot hide a newer successful refresh', async () => {
    const h = await savedConversation()
    const { wait, release } = pause()
    const read = vi.spyOn(storage, 'listSessions').mockReturnValueOnce(
      wait.then(() => {
        throw new Error('private delayed failure')
      }),
    )
    try {
      const pending = h.store.refreshSessions()
      expect(read).toHaveBeenCalledOnce()
      await h.store.refreshSessions()
      release()
      await pending
      expect(h.store.get().sessions).toHaveLength(1)
    } finally {
      read.mockRestore()
    }
  })

  it('detail view marks a recording gap between turns instead of joining the speech around it', async () => {
    await openDetail(
      [{ from: 1200, to: 1500 }],
      [{ sessionId: 's1', at: 1600, text: 'また会いましたね', speaker: 'other' }],
    )
    const tr = $('[data-testid="detail-transcript"]')
    expect(tr.querySelectorAll('[data-testid="transcript-gap"]')).toHaveLength(1)
    expect(tr.textContent).not.toContain('こんにちはまた会いましたね')
    expect(tr.querySelectorAll('.turn')).toHaveLength(2)
  })

  it('no Clipboard API → clear toast, not a raw error; a rejected copy or share → its own toast; share cancel is silent', async () => {
    const h = await openDetail()
    setNav('share', undefined)
    setNav('clipboard', undefined)
    await click($('[data-testid="export"]'))
    expect(h.overlays.toasts.at(-1)).toEqual({ message: EXPORT_ERROR.noClipboard, tone: 'danger' })
    setNav('clipboard', { writeText: () => Promise.reject(new DOMException('denied', 'NotAllowedError')) })
    await click($('[data-testid="export"]'))
    expect(h.overlays.toasts.at(-1)).toEqual({ message: EXPORT_ERROR.copy, tone: 'danger' })
    let copied = ''
    setNav('clipboard', {
      writeText: async (t: string) => {
        copied = t
      },
    })
    await click($('[data-testid="export"]'))
    expect(h.overlays.toasts.at(-1)).toEqual({ message: 'コピーしました', tone: 'success' })
    expect(copied).toContain('こんにちは')
    setNav('share', () => Promise.reject(new TypeError('share failed')))
    h.overlays.chooseAnswers.push('share')
    await click($('[data-testid="export"]'))
    expect(h.overlays.toasts.at(-1)).toEqual({ message: EXPORT_ERROR.share, tone: 'danger' })
    const n = h.overlays.toasts.length
    setNav('share', () => Promise.reject(new DOMException('cancel', 'AbortError')))
    h.overlays.chooseAnswers.push('share')
    await click($('[data-testid="export"]'))
    expect(h.overlays.toasts).toHaveLength(n)
    setNav('share', undefined)
  })

  it('detail 議事録 tab (SPEC §18.4): items with Q/（未回答）; empty text; export lists them (M7)', async () => {
    const h = await openDetail([], [], true)
    await ion($('[data-testid="detail-tabs"]'), 'ionChange', { value: 'minutes' })
    const list = $('[data-testid="minute-list"]').textContent ?? ''
    expect(list).toContain('話題')
    expect(list).toContain('週末の予定')
    expect(list).toContain('何時に集合？')
    expect(list).toContain('（未回答）')
    let copied = ''
    setNav('share', undefined)
    setNav('clipboard', {
      writeText: async (t: string) => {
        copied = t
      },
    })
    await click($('[data-testid="export"]'))
    expect(copied).toContain('■ 議事録')
    expect(copied).toContain('Q: 何時に集合？')
    expect(h.overlays.toasts.at(-1)?.message).toBe('コピーしました')
  })

  it('shows an incomplete save on the list, in detail and before the exported transcript', async () => {
    const h = await savedConversation()
    expect($('[data-session]').textContent).not.toContain('一部を保存できませんでした')
    await h.db.sessions.update('s1', { saveIncomplete: true, endMinutesLimited: true })
    await h.store.refreshSessions()
    await settle()
    expect($('[data-session]').textContent).toContain('一部を保存できませんでした')
    await click($('[data-session]'))
    await vi.waitFor(() => expect(top().textContent).toContain('会話の一部を保存できませんでした'))
    await ion($('[data-testid="detail-tabs"]'), 'ionChange', { value: 'minutes' })
    expect(top().textContent).toContain('会話の一部を保存できませんでした')
    expect(top().textContent).toContain('直近3,000字')
    expect(top().textContent).not.toContain('文字起こしで確認できます')
    const writeText = vi.fn(async (_: string) => {})
    setNav('share', undefined)
    setNav('clipboard', { writeText })
    await click($('[data-testid="export"]'))
    const text = writeText.mock.calls[0]?.[0]
    expect(text).toMatch(/会話の一部を保存できませんでした[\s\S]*■ 文字起こし[\s\S]*こんにちは[\s\S]*直近3,000字/)
    expect(text).not.toContain('文字起こしで確認できます')
  })

  it('M9: the size notice stays in saved detail and the export even with no minutes', async () => {
    const h = await openDetail()
    expect(top().textContent).not.toContain('直近3,000字')
    await h.db.sessions.update('s1', { endMinutesLimited: true })
    await settle(30)
    expect(top().textContent).toContain('直近3,000字')
    await ion($('[data-testid="detail-tabs"]'), 'ionChange', { value: 'minutes' })
    expect(top().textContent).toContain('直近3,000字')
    const writeText = vi.fn(async (_: string) => {})
    setNav('share', undefined)
    setNav('clipboard', { writeText })
    await click($('[data-testid="export"]'))
    expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/こんにちは[\s\S]*■ 議事録[\s\S]*直近3,000字/))
  })

  it('detail open while the End catch-up runs: minutes saved later appear and reach the export', async () => {
    const h = await openDetail()
    await ion($('[data-testid="detail-tabs"]'), 'ionChange', { value: 'minutes' })
    expect(top().textContent).toContain('議事録はありません')
    await appendMinutesIfSaved(h.db, [{ sessionId: 's1', at: 1900, kind: 'todo', text: '資料を送る', answer: '' }])
    await settle(30)
    expect($('[data-testid="minute-list"]').textContent ?? '').toContain('資料を送る')
    let copied = ''
    setNav('share', undefined)
    setNav('clipboard', {
      writeText: async (t: string) => {
        copied = t
      },
    })
    await click($('[data-testid="export"]'))
    expect(copied).toContain('資料を送る')
  })

  it('detail 議事録 tab without items shows 議事録はありません', async () => {
    await openDetail()
    await ion($('[data-testid="detail-tabs"]'), 'ionChange', { value: 'minutes' })
    expect(top().textContent).toContain('議事録はありません')
  })
})

describe('live 議事録 tab (SPEC §18.4)', () => {
  it('empty text first, then items from the controller, newest last', async () => {
    const h = await harness()
    await click($('[data-testid="home-start"]'))
    await click($('[data-testid="start-go"]'))
    await settle()
    await ion($('[data-testid="live-tabs"]'), 'ionChange', { value: 'minutes' })
    expect(top().textContent).toContain(
      'まだありません。数分話すと、ここに話題・質問と答え・決まったことが追加されます。',
    )
    h.controller.patchLive({
      minutes: [
        { id: 1, at: 0, kind: 'topic', text: '売上の話', answer: '' },
        { id: 2, at: 1, kind: 'qa', text: '何%？', answer: '12%' },
        { id: 3, at: 2, kind: 'todo', text: '資料を送る', answer: '' },
      ],
    })
    await settle()
    const items = [...document.querySelectorAll('[data-testid="minute-list"] ion-item')].map((e) =>
      e.getAttribute('data-kind'),
    )
    expect(items).toEqual(['topic', 'qa', 'todo'])
    const text = $('[data-testid="minute-list"]').textContent ?? ''
    expect(text).toContain('決定・やること')
    expect(text).toContain('12%')
  })
})

describe('phone storage warning', () => {
  const warning = 'アプリの保存領域が残りわずかです'
  const mib = 1024 * 1024
  const remaining = (n: number) => ({ quota: 100 * mib, usage: (100 - n) * mib })
  it('stops estimating storage for a replaced phone shell', async () => {
    const previous = await harness()
    const refresh = vi.spyOn(previous.env.store, 'refreshStorage')
    await harness()
    refresh.mockClear()
    window.dispatchEvent(new Event('pageshow'))
    expect(refresh).not.toHaveBeenCalled()
  })
  it('warns at 10 MiB, keeps Start available and clears above 12 MiB', async () => {
    const estimate = vi.fn(async () => remaining(20))
    vi.stubGlobal('navigator', { storage: { estimate } })
    try {
      const h = await harness()
      await settle()
      expect(top().textContent).not.toContain(warning)
      estimate.mockResolvedValue(remaining(10))
      await click($('[data-testid=home-start]'))
      expect(top().textContent).toContain(warning)
      expect(top().textContent).toContain('「会話」タブ')
      expect(disabled($('[data-testid=start-go]'))).toBe(false)
      await click(byText('閉じる', 'ion-button'))
      estimate.mockResolvedValue(remaining(12))
      window.dispatchEvent(new Event('pageshow'))
      await settle()
      expect(top().textContent).toContain(warning)
      estimate.mockResolvedValue(remaining(13))
      h.env.nav.selectTab('sessions')
      await vi.waitFor(() => expect(top().textContent).not.toContain(warning))
      await settle()
      estimate.mockResolvedValue(remaining(9))
      window.dispatchEvent(new Event('pageshow'))
      await vi.waitFor(() => expect(top().textContent).toContain(warning))
      estimate.mockResolvedValue(remaining(13))
      h.env.nav.selectTab('home')
      await vi.waitFor(() => expect(top().textContent).not.toContain(warning))
      estimate.mockResolvedValue(remaining(10))
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.waitFor(() => expect(top().textContent).toContain('残量の反映には時間がかかる'))
    } finally {
      vi.unstubAllGlobals()
    }
  })
  it('rechecks while saving a live conversation and stops polling on pause', async () => {
    const h = await harness()
    const estimate = vi.fn(async () => remaining(20))
    vi.stubGlobal('navigator', { storage: { estimate } })
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      await click($('[data-testid=home-start]'))
      await click($('[data-testid=start-go]'))
      expect(top().textContent).not.toContain(warning)
      estimate.mockResolvedValue(remaining(9))
      await vi.advanceTimersByTimeAsync(60000)
      await settle()
      expect($('ion-footer').textContent).toContain(warning)
      expect($('ion-footer').textContent).toContain('会話を保存できない場合があります')
      h.controller.patchLive({ persisted: false, phase: 'live' })
      await settle()
      expect(h.store.get().lowStorage).toBe(true)
      expect($('ion-footer').textContent).not.toContain(warning)
      estimate.mockClear()
      await vi.advanceTimersByTimeAsync(60000)
      expect(estimate).not.toHaveBeenCalled()
      h.controller.patchLive({ persisted: true })
      await settle()
      await h.controller.pause()
      await settle()
      estimate.mockClear()
      await vi.advanceTimersByTimeAsync(60000)
      expect(estimate).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })
  it('ignores stale, invalid and rejected estimates', async () => {
    const h = await harness()
    const estimate = vi.fn<() => Promise<StorageEstimate>>()
    vi.stubGlobal('navigator', { storage: { estimate } })
    try {
      const { refreshStorage } = h.env.store
      let finish!: (value: StorageEstimate) => void
      estimate.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve
        }),
      )
      const old = refreshStorage()
      estimate.mockResolvedValueOnce(remaining(10))
      await refreshStorage()
      finish(remaining(90))
      await old
      expect(h.store.get().lowStorage).toBe(true)
      estimate.mockRejectedValueOnce(new Error('private'))
      await refreshStorage()
      expect(h.store.get().lowStorage).toBe(true)
      for (const invalid of [
        { quota: Infinity, usage: 0 },
        { quota: NaN, usage: 0 },
        { quota: 20 * mib },
        { quota: 20 * mib, usage: NaN },
      ]) {
        estimate.mockResolvedValueOnce(invalid)
        await refreshStorage()
        expect(h.store.get().lowStorage).toBe(true)
      }
      const detailed = { quota: 13 * mib, usage: 0, usageDetails: { indexedDB: 0 } }
      estimate.mockResolvedValueOnce(detailed)
      await refreshStorage()
      expect(h.store.get().lowStorage).toBe(false)
      for (const invalid of [{}, { usage: 0, quota: 0 }, { quota: 10, usage: -1 }, { quota: 1, usage: Infinity }]) {
        estimate.mockResolvedValueOnce(invalid)
        await refreshStorage()
        expect(h.store.get().lowStorage).toBe(false)
      }
      estimate.mockResolvedValueOnce({ quota: 1, usage: 2 })
      await refreshStorage()
      expect(h.store.get().lowStorage).toBe(true)
      vi.stubGlobal('navigator', {})
      await expect(refreshStorage()).resolves.toBeUndefined()
      expect(h.store.get().lowStorage).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

it.each(['saved', 'empty', 'captions', 'noSave'] as const)(
  'offers participant editing only for a newly saved session (%s)',
  async (kind) => {
    const h = await harness()
    const mode = h.store.get().modes[0]!
    await h.controller.startSession({ modeId: kind === 'captions' ? CAPTIONS_ONLY_ID : mode.id, mic: 'phone' })
    if (kind !== 'empty') h.controller.tick()
    if (kind === 'noSave') h.controller.patchLive({ persisted: false })
    const id = h.controller.getState().live!.id
    await h.controller.end()
    await h.store.refreshSessions()
    await settle()
    const prompt = () => h.root.querySelector('[data-testid=participant-prompt]')
    if (kind !== 'saved') {
      expect(prompt()).toBeNull()
      expect(await h.db.sessions.count()).toBe(0)
      return
    }
    expect(prompt()?.textContent).toContain('参加')
    expect((await listSessions(h.db))[0]?.id).toBe(id)
    await click($('[data-testid=dismiss-participants]'))
    await h.store.refreshSessions()
    await settle()
    expect(prompt()).toBeNull()
    expect((await listSessions(h.db))[0]?.id).toBe(id)
  },
)
it.each(['home', 'today'] as const)(
  'refreshes the task day on foreground after missing midnight, keeping completed items out of Today (%s)',
  async (tab) => {
    const h = await harness()
    const now = vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 11, 31, 23, 59).getTime())
    try {
      const draft = {
        title: '翌年の予定',
        category: '家庭' as const,
        urgent: false,
        due: '2027-01-01',
        status: 'open' as const,
        createdAt: 10,
        revision: 1,
      }
      await h.db.tasks.bulkAdd([
        { ...draft, id: 'a' },
        { ...draft, id: 'b', title: '処理済み', status: 'done' },
      ])
      if (tab === 'today') h.env.nav.selectTab('today')
      else await click($('[data-testid=tasks]'))
      await vi.waitFor(() => expect(top().textContent).toContain('今日までに期限'))
      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
      document.dispatchEvent(new Event('visibilitychange'))
      now.mockReturnValue(new Date(2027, 0, 1, 1).getTime())
      hidden.mockReturnValue(false)
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.waitFor(() => expect(top().textContent).toContain('翌年の予定'))
      expect(top().textContent).not.toContain('処理済み')
      hidden.mockRestore()
    } finally {
      now.mockRestore()
    }
  },
)
it.each(['AbortError', 'DatabaseClosedError'])(
  'hides the draft on %s, retries and reconciles status-only changes',
  async (name) => {
    const h = await harness()
    const task = {
      id: 'saved',
      title: '提出',
      category: '仕事' as const,
      urgent: false,
      due: null,
      status: 'open' as const,
      createdAt: 10,
      revision: 1,
    }
    await h.db.tasks.add(task)
    await click($('[data-testid=tasks]'))
    await ion($('[data-testid=task-filter]'), 'ionChange', { value: 'all' })
    await vi.waitFor(() => expect($('[data-testid=edit-task]')).toBeTruthy())
    await click($('[data-testid=edit-task]'))
    await input($('[data-testid=task-title]'), '提出先の確認')
    const read = vi.spyOn(h.db.tasks, 'toArray').mockRejectedValue(Object.assign(new Error('private'), { name }))
    await h.db.tasks.update('saved', { status: 'done', revision: 2 })
    await vi.waitFor(() => expect(top().textContent).toContain('やることを読み込めませんでした'))
    expect(top().textContent).not.toContain('private')
    expect(top().querySelector('[data-testid=save-task]')).toBeNull()
    read.mockRestore()
    await click(byText('再試行', 'ion-button'))
    await vi.waitFor(() => expect($('[data-testid=task-title]').getAttribute('value')).toBe('提出先の確認'))
    await click($('[data-testid=save-task]'))
    await vi.waitFor(async () =>
      expect(await h.db.tasks.get('saved')).toMatchObject({ status: 'done', title: '提出先の確認', revision: 3 }),
    )
    await vi.waitFor(() => expect($('[data-testid=edit-task]')).toBeTruthy())
    await click($('[data-testid=edit-task]'))
    await h.db.tasks.update('saved', { title: '競合', revision: 4 })
    await vi.waitFor(() => expect(disabled($('[data-testid=save-task]'))).toBe(true))
    await click(byText('読み直す', 'ion-button'))
    expect($('[data-testid=task-title]').getAttribute('value')).toBe('競合')
  },
)
it.each(['before', 'writing'])(
  'cancels a task write on Back (%s) and lets a cancelled swipe save again',
  async (when) => {
    const h = await harness()
    await click($('[data-testid=tasks]'))
    await click($('[data-testid=add-task]'))
    await input($('[data-testid=task-title]'), '来週の予定')
    const nav = top().closest('ion-nav')!
    const leave = () => nav.dispatchEvent(new Event('ionNavWillChange'))
    if (when === 'before') leave()
    else {
      const startBack = () => {
        h.db.tasks.hook('creating').unsubscribe(startBack)
        leave()
      }
      h.db.tasks.hook('creating', startBack)
    }
    await click($('[data-testid=save-task]'))
    await vi.waitFor(() =>
      expect(h.overlays.toasts.map((t) => t.message)).toEqual(['画面が切り替わったため保存できませんでした。']),
    )
    expect(await h.db.tasks.count()).toBe(0)
    nav.dispatchEvent(new Event('ionNavDidChange'))
    await click($('[data-testid=save-task]'))
    await vi.waitFor(async () => expect(await h.db.tasks.count()).toBe(1))
  },
)
it('does not warn before typing or leave Today on cancel', async () => {
  await harness()
  await click($('[data-testid=tasks]'))
  await click($('[data-testid=add-task]'))
  expect(top().textContent).not.toContain('2,000文字')
  await input($('[data-testid=task-title]'), '   ')
  expect(top().textContent).toContain('2,000文字')
  await click(byText('キャンセル', 'ion-button'))
  expect($('[data-testid=task-filter]').getAttribute('value')).toBe('today')
})
it('rolls Today at the new local midnight after returning in another zone on the same date', async () => {
  const h = await harness()
  const original = process.env.TZ
  const at = Date.parse('2026-11-01T09:15:00Z')
  const now = vi.spyOn(Date, 'now').mockReturnValue(at)
  try {
    process.env.TZ = 'America/Los_Angeles'
    await h.db.tasks.add({
      id: 'due',
      title: '新しい日',
      category: '家庭',
      urgent: false,
      due: '2026-11-02',
      status: 'open',
      createdAt: 1,
      revision: 1,
    })
    await click($('[data-testid=tasks]'))
    await vi.waitFor(() => expect(top().textContent).toContain('今日までに期限'))
    window.dispatchEvent(new Event('pagehide'))
    process.env.TZ = 'Asia/Tokyo'
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    window.dispatchEvent(new Event('pageshow'))
    now.mockReturnValue(at + 5.75 * 3600000)
    await vi.advanceTimersByTimeAsync(5.75 * 3600000)
    vi.useRealTimers()
    await vi.waitFor(() => expect(top().textContent).toContain('今日が期限（1）'))
    expect(top().textContent).toContain('新しい日')
  } finally {
    vi.useRealTimers()
    now.mockRestore()
    if (original === undefined) delete process.env.TZ
    else process.env.TZ = original
  }
})

it('keeps the preferred mic when starting phone recording and restores the lens separately', async () => {
  const h = await harness(configured({ mic: 'glasses' }))
  await click($('[data-testid=home-start]'))
  await ion($('[data-testid=start-modes]'), 'ionChange', { value: 'lecture' })
  await ion($('[data-testid=start-lens-off]'), 'ionChange', { checked: true })
  expect(top().textContent).toContain('スマホのマイクを使います')
  await click($('[data-testid=start-go]'))
  await settle()
  expect(h.store.get().settings).toMatchObject({ mic: 'glasses', lensOff: false, activeModeId: 'lecture' })
  expect(h.controller.getState().live).toMatchObject({ lensOff: true, mic: 'phone' })
  await click($('[data-testid=live-lens-toggle]'))
  expect(h.controller.getState().live).toMatchObject({ lensOff: false, mic: 'phone' })
  await click($('[data-testid=live-lens-toggle]'))
  await click($('[data-testid=minimize]'))
  expect($('[data-testid=live-banner]').textContent).toContain('グラス表示オフ')
})
it('uses the recorder default for the shortcut and permits a visible Start override', async () => {
  const h = await harness(configured({ lensOff: true, mic: 'glasses' }))
  expect($('[data-testid=captions-shortcut]').textContent).toContain('スマホマイク')
  await click($('[data-testid=captions-shortcut]'))
  expect(h.controller.getState().live).toMatchObject({ lensOff: true, mic: 'phone' })
  await h.controller.end()
  await settle()
  await click($('[data-testid=home-start]'))
  await ion($('[data-testid=start-lens-off]'), 'ionChange', { checked: false })
  await click($('[data-testid=start-go]'))
  expect(h.controller.getState().live).toMatchObject({ lensOff: false, mic: 'glasses' })
  expect(h.store.get().settings.lensOff).toBe(true)
})

it('holds phone starts while the lens default is being saved and refreshes an open sheet', async () => {
  const h = await harness()
  await click($('[data-testid=home-start]'))
  const write = h.kv.set.bind(h.kv)
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  vi.spyOn(h.kv, 'set').mockImplementationOnce(async (...args) => {
    await gate
    return write(...args)
  })
  const saving = h.env.store.saveLensOff(true)
  try {
    await settle()
    expect(disabled($('[data-testid=start-go]'))).toBe(true)
    expect(await startFromPhone(h.env, CAPTIONS_ONLY_ID, 'glasses')).toBe(false)
    expect(h.controller.getState().live).toBeNull()
  } finally {
    release()
    await saving
  }
  await settle()
  expect(top().textContent).toContain('スマホのマイクを使います')
  await click($('[data-testid=start-go]'))
  expect(h.controller.getState().live?.lensOff).toBe(true)
})
it('retries recognition on the phone and shows the effective mic after restoring the display', async () => {
  const h = await harness(configured({ lensOff: true, mic: 'glasses' }))
  let finish!: () => void
  const retryStt = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve
      }),
  )
  Object.assign(h.controller, { retryStt })
  await click($('[data-testid=captions-shortcut]'))
  h.controller.patchLive({ canRetryStt: true })
  await settle()
  await click($('[data-testid=retry-recognition]'))
  await click($('[data-testid=retry-recognition]'))
  finish()
  await settle()
  expect(retryStt).toHaveBeenCalledOnce()
  await click($('[data-testid=live-lens-toggle]'))
  h.env.nav.selectTab('settings')
  await settle()
  expect($('[data-testid=nav-stt]').textContent).toContain('既定のマイク: グラス')
  await click($('[data-testid=nav-stt]'))
  expect($('[data-testid=mic-segment]').getAttribute('value')).toBe('phone')
})

it('edits the saved microphone separately while recording with the lens off', async () => {
  const h = await harness(configured({ lensOff: true, mic: 'phone' }))
  await click($('[data-testid=captions-shortcut]'))
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid=nav-stt]'))
  expect(top().textContent).toContain('次回のマイク')
  expect(top().textContent).toContain('グラス表示オンで会話を始めるとき')
  expect(top().textContent).toContain('表示オンで復元した会話の最初の再開をスマホから行うとき')
  expect(top().textContent).toContain('スマホから翻訳を始めるとき')
  expect(top().textContent).toContain('動作チェック')
  expect(top().textContent).toContain('この会話のマイクはスマホです')
  h.controller.patchLive({ mic: 'glasses' })
  await settle()
  expect(top().textContent).toContain('この会話のマイクはグラスです')
  h.controller.patchLive({ mic: 'phone' })
  await settle()
  await ion($('[data-testid=mic-segment]'), 'ionChange', { value: 'glasses' })
  expect(h.store.get().settings.mic).toBe('glasses')
  expect(h.controller.getState().live).toMatchObject({ mic: 'phone', lensOff: true })
})

describe('§65 local suggestions', () => {
  it.each([
    [
      'lecture',
      '本日の講義を始めます。',
      '教科書の第３章を開いてください。',
      '次回の授業までに課題を提出してください。',
    ],
    ['conversation', '定例会議を始めましょう。', '今日の議題は移行の進捗です。', '担当者と期限を決めましょう。'],
    ['listening', 'ちょっと相談したいことがあります。', '最近とても悩んでいて、誰かに話を聞いてほしいです。'],
    ['debate', '今回の論題は制服の是非です。', '賛成側の主張に対して反対側から反論します。'],
    [null, '授業。', '授業。', '授業。'],
    [null, '定例会議で議題と担当者を決めます。', '講義では教科書を読んで課題を提出します。'],
    [null, 'お疲れ様でした。', 'また明日。'],
    [null, '今日は講義に行けません。', '会議があるんです。'],
    [
      'lecture',
      'Welcome to this lecture.',
      'Open your textbook to chapter five.',
      'Please submit the assignment before the next class.',
    ],
    [
      'conversation',
      "Let's start the team meeting.",
      'The first agenda item is the project deadline.',
      'Who owns this action item?',
    ],
  ] as const)('detects %s from %s', (expected, ...lines) => {
    expect(classifyMode(lines.map(String))).toBe(expected ?? undefined)
  })
  async function saved(check?: 'ok' | 'fail') {
    const h = await harness()
    if (check) {
      const settings = h.store.get().settings
      if (check === 'fail') await h.store.update((s) => ({ ...s, activeSttId: null }))
      await h.controller.runSelfCheck()
      expect(h.controller.getState().selfCheck?.stages[0]?.state).toBe(check)
      if (check === 'fail') await h.store.update(() => settings)
    }
    await h.controller.startSession({ modeId: 'conversation', mic: 'phone' })
    const id = h.controller.getState().live!.id
    h.controller.patchLive({
      transcript: [
        { id: 1, at: 10, speaker: 'other', text: '本日の講義を始めます。教科書を開いてください。', final: true },
      ],
    })
    await h.controller.end()
    await h.store.refreshSessions()
    await settle()
    return { h, id }
  }
  const card = () => document.querySelector('[data-testid=mode-suggestion]')
  it.each(['ok', 'fail'] as const)('offers a suggestion after a completed self-check (%s)', async (check) => {
    await saved(check)
    expect(card()?.textContent).toContain('講義')
  })
  it('hides suggestions through self-check cancellation cleanup', async () => {
    const { h } = await saved()
    h.controller.setState({ selfCheck: null, selfCheckStopping: true })
    await settle()
    expect(card()).toBeNull()
    h.controller.setState({ selfCheckStopping: false })
    await settle()
    expect(card()).toBeTruthy()
  })
  it('previews without changing defaults or starting and dismisses independently', async () => {
    const { h } = await saved()
    expect(card()?.textContent).toContain('講義')
    expect(card()?.textContent).not.toContain('教科書')
    await click($('[data-testid=preview-mode]'))
    expect($('[data-testid=start-modes]').getAttribute('value')).toBe('lecture')
    await click(byText('閉じる', 'ion-button'))
    expect(h.controller.getState().live).toBeNull()
    expect(h.store.get().settings.activeModeId).toBe('conversation')
    await click(byText('提案を閉じる', 'ion-button'))
    await h.store.refreshSessions()
    await settle()
    expect(card()).toBeNull()
    expect($('[data-testid=participant-prompt]')).toBeTruthy()
  })
  it('tracks corrections, blanking, privacy and deletion', async () => {
    const { h, id } = await saved()
    expect(card()).toBeTruthy()
    const row = await h.db.segments.where('sessionId').equals(id).first()
    await h.db.segments.update(row!.id!, { editedText: '' })
    await settle()
    expect(card()).toBeNull()
    await h.db.segments.update(row!.id!, { editedText: '論題への反論を聞きます。' })
    await settle()
    expect(card()?.textContent).toContain('討論')
    await h.store.update((s) => ({ ...s, privateMode: true }))
    await settle()
    expect(card()).toBeNull()
    await h.store.update((s) => ({ ...s, privateMode: false }))
    await settle()
    expect(card()).toBeTruthy()
    await h.db.sessions.delete(id)
    await settle()
    expect(card()).toBeNull()
  })
  it('excludes previous, selected, incomplete, obsolete and repurposed modes', async () => {
    const { h, id } = await saved()
    const m = h.store.get().modes.find((m) => m.id === 'lecture')!
    expect(suggestedPreset('lecture', [])).toBeUndefined()
    expect(suggestedPreset('lecture', [{ ...m, purpose: '変更' }])).toBeUndefined()
    expect(suggestedPreset('lecture', [{ ...m, noSave: true }])).toBeUndefined()
    await h.store.update((s) => ({ ...s, activeModeId: 'lecture' }))
    await settle()
    expect(card()).toBeNull()
    await h.db.sessions.update(id, { modeId: 'lecture' })
    expect(await suggestedMode(h.db, id)).toBeUndefined()
    await h.db.sessions.update(id, { modeId: 'conversation', saveIncomplete: true })
    expect(await suggestedMode(h.db, id)).toBeUndefined()
    await h.db.sessions.update(id, { saveIncomplete: false })
    expect(await suggestedMode(h.db, id)).toBe('lecture')
    await h.db.segments.bulkAdd(
      Array.from({ length: 100 }, (_, at) => ({
        at: 100 + at,
        sessionId: id,
        speaker: 'other' as const,
        text: 'こんにちは',
      })),
    )
    expect(await suggestedMode(h.db, id)).toBeUndefined()
  })
})

it.each(['today', 'home'])('§77 reviews dictation before replacing the title and saving from %s', async (tab) => {
  const { env, db } = await harness()
  let finish!: () => void
  const result = new Promise<{ text: string }>((resolve) => {
    finish = () => resolve({ text: '資料を提出' })
  })
  const voice = vi.fn(() => ({ finish, cancel: vi.fn(), result }))
  env.controller.dictatePhone = voice
  if (tab === 'today') env.nav.selectTab('today')
  else await click($('[data-testid=tasks]'))
  await settle()
  await click($('[data-testid=add-task]'))
  const title = () => $('[data-testid=task-title]') as HTMLInputElement
  const save = () => $('[data-testid=save-task]')
  await input(title(), '手入力の案')
  await ion($('ion-select'), 'ionChange', { value: '仕事' })
  await ion($('ion-toggle'), 'ionChange', { checked: true })
  const date = $('input[type=date]') as HTMLInputElement
  date.value = '2027-01-02'
  date.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  expect(voice).not.toHaveBeenCalled()
  expect($('[data-testid=voice-task]').textContent).toContain('スマホのマイク')
  await click($('[data-testid=begin-voice]'))
  expect(voice).toHaveBeenCalledOnce()
  expect(disabled(save())).toBe(true)
  await click(save())
  finish()
  await settle()
  expect(title().value).toBe('手入力の案')
  expect(disabled(save())).toBe(true)
  await click(save())
  expect(await db.tasks.count()).toBe(0)
  await click($('[data-testid=use-voice]'))
  expect(title().value).toBe('資料を提出')
  expect(await db.tasks.count()).toBe(0)
  await click(save())
  await vi.waitFor(async () =>
    expect(await db.tasks.toArray()).toMatchObject([
      { title: '資料を提出', urgent: true, due: '2027-01-02', category: '仕事' },
    ]),
  )
  expect(await db.chats.count()).toBe(0)
})
it.each(['hide', 'tab', 'cancel'])('§77 drops recognition arriving after %s', async (why) => {
  const { env, db } = await harness()
  const cancel = vi.fn()
  let finish!: () => void
  const result = new Promise<{ text: string }>((resolve) => {
    finish = () => resolve({ text: '古い結果' })
  })
  env.controller.dictatePhone = () => ({ finish, cancel, result })
  env.nav.selectTab('today')
  await settle()
  await click($('[data-testid=add-task]'))
  await input($('[data-testid=task-title]'), '手入力')
  await click($('[data-testid=begin-voice]'))
  if (why === 'tab') env.nav.selectTab('home')
  else if (why === 'hide') window.dispatchEvent(new Event('pagehide'))
  else await click(byText('キャンセル', 'ion-button'))
  await settle()
  expect(cancel).toHaveBeenCalledOnce()
  finish()
  if (why === 'tab') env.nav.selectTab('today')
  if (why === 'hide') window.dispatchEvent(new Event('pageshow'))
  await settle()
  expect(top().textContent).not.toContain('古い結果')
  expect(top().querySelector('[data-testid=use-voice]')).toBeNull()
  if (why !== 'cancel') expect(($('[data-testid=task-title]') as HTMLIonInputElement).value).toBe('手入力')
  expect(await db.tasks.count()).toBe(0)
})
it.each(['conflict', 'remove', 'success'])('§77 edits an existing task safely on %s', async (why) => {
  const { env, db } = await harness()
  await db.tasks.add({
    id: 'a',
    title: '元の内容',
    category: '家庭',
    urgent: true,
    due: null,
    status: 'open',
    createdAt: 1,
    revision: 1,
  })
  let finish!: () => void
  const cancel = vi.fn()
  const result = new Promise<{ text: string }>((resolve) => {
    finish = () => resolve({ text: '認識した内容' })
  })
  env.controller.dictatePhone = () => ({ finish, cancel, result })
  await click($('[data-testid=tasks]'))
  await ion($('[data-testid=task-filter]'), 'ionChange', { value: 'all' })
  await vi.waitFor(() => expect($('[data-testid=edit-task]')).toBeTruthy())
  await click($('[data-testid=edit-task]'))
  await click($('[data-testid=begin-voice]'))
  if (why === 'success') {
    finish()
    await settle()
    await click($('[data-testid=use-voice]'))
    expect((await db.tasks.get('a'))?.title).toBe('元の内容')
    await click($('[data-testid=save-task]'))
    await vi.waitFor(async () =>
      expect(await db.tasks.get('a')).toMatchObject({
        title: '認識した内容',
        category: '家庭',
        urgent: true,
        revision: 2,
      }),
    )
    return
  }
  if (why === 'remove') await db.tasks.delete('a')
  else await db.tasks.update('a', { title: '別画面から更新', revision: 2 })
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce())
  finish()
  await settle()
  expect(top().textContent).not.toContain('認識した内容')
  if (why === 'remove') {
    expect(await db.tasks.count()).toBe(0)
    return
  }
  await click($('[data-testid=save-task]'))
  expect((await db.tasks.get('a'))?.title).toBe('別画面から更新')
  await click(byText('読み直す', 'ion-button'))
  expect($('[data-testid=task-title]').getAttribute('value')).toBe('別画面から更新')
})
it('§77 cancels live task input on a mic change and never falls back to the idle mic', async () => {
  const h = await harness()
  await h.controller.startSession({ modeId: 'conversation', mic: 'phone' })
  const live = h.controller.getState().live!
  h.controller.patchLive({ persisted: false, mode: { ...live.mode, noSave: true } })
  const cancel = vi.fn()
  let finish!: () => void
  const result = new Promise<{ text: string }>((resolve) => {
    finish = () => resolve({ text: '前のマイクの結果' })
  })
  const dictate = vi.fn(() => ({ finish, cancel, result }))
  h.env.controller.dictate = dictate
  h.env.controller.dictatePhone = vi.fn()
  h.env.nav.selectTab('today')
  await settle()
  await click($('[data-testid=add-task]'))
  await vi.waitFor(() => expect($('[data-testid=voice-task]').textContent).toContain('字幕が途切れます'))
  await click($('[data-testid=begin-voice]'))
  expect(dictate).toHaveBeenCalledWith(live.id, 'phone')
  h.controller.patchLive({ mic: 'glasses' })
  await settle()
  expect(cancel).toHaveBeenCalledOnce()
  finish()
  await settle()
  expect(top().textContent).not.toContain('前のマイクの結果')
  expect($('[data-testid=voice-task]').textContent).toContain('グラスのマイク')
  h.controller.patchLive({ phase: 'paused' })
  await settle()
  expect(disabled($('[data-testid=begin-voice]'))).toBe(true)
  expect(h.env.controller.dictatePhone).not.toHaveBeenCalled()
  expect(await h.db.tasks.count()).toBe(0)
})

it('I-095 manual task and note remain accessible during a non-persisting conversation', async () => {
  const h = await harness()
  const el = (s: string) => $('[data-testid=' + s + ']')
  const press = (s: string) => click(el(s))
  await h.controller.startSession({ modeId: 'conversation', mic: 'phone' })
  h.controller.patchLive({ persisted: false, mode: { ...h.controller.getState().live!.mode, noSave: true } })
  await settle()
  await press('tasks')
  await press('add-task')
  await input(el('task-title'), '明日図書館へ')
  await press('save-task')
  await vi.waitFor(async () => expect(await h.db.tasks.count()).toBe(1))
  h.env.nav.selectTab('sessions')
  await settle()
  await press('notes-open')
  await vi.waitFor(() => expect(el('note-add')).toBeTruthy())
  await ion(el('notes-tab'), 'ionChange', { value: 'note' })
  await press('note-add')
  await input(el('note-title'), 'メモ')
  await input(el('note-body'), '手入力の内容')
  await press('note-save')
  await vi.waitFor(async () => expect(await h.db.notes.count()).toBe(1))
  expect(h.controller.getState().live?.persisted).toBe(false)
  await h.controller.end()
  await settle()
  expect((await h.db.tasks.toArray())[0]?.sessionId).toBeUndefined()
  expect((await h.db.tasks.toArray())[0]?.title).toBe('明日図書館へ')
  expect((await h.db.notes.toArray())[0]?.body).toBe('手入力の内容')
})

it('§77 preserves typing after failed recognition and a refused retry, unlocking save on discard', async () => {
  const { env, db } = await harness()
  const job = (value: { error: string } | { text: string }) => ({
    finish: vi.fn(),
    cancel: vi.fn(),
    result: Promise.resolve(value),
  })
  env.controller.dictatePhone = vi
    .fn()
    .mockReturnValueOnce(job({ error: '聞き取れませんでした' }))
    .mockReturnValueOnce(job({ text: '別の案' }))
    .mockReturnValueOnce(job({ error: 'マイク拒否' }))
  await click($('[data-testid=tasks]'))
  await click($('[data-testid=add-task]'))
  await input($('[data-testid=task-title]'), '元の案')
  const begin = () => click($('[data-testid=begin-voice]'))
  await begin()
  expect(top().textContent).toContain('聞き取れませんでした')
  expect(disabled($('[data-testid=save-task]'))).toBe(false)
  await begin()
  await begin()
  expect(top().textContent).toContain('マイク拒否')
  expect(top().textContent).toContain('別の案')
  expect(disabled($('[data-testid=save-task]'))).toBe(true)
  await begin()
  expect(top().textContent).toContain('音声入力を開始できません')
  expect(top().textContent).toContain('別の案')
  expect(disabled($('[data-testid=save-task]'))).toBe(true)
  await click(byText('破棄', 'ion-button'))
  await click($('[data-testid=save-task]'))
  await vi.waitFor(async () => expect(await db.tasks.toArray()).toMatchObject([{ title: '元の案' }]))
})

it('§77 cancels when leaving an editor remounted on an inactive tab', async () => {
  const h = await harness()
  h.env.nav.selectTab('today')
  await settle()
  await click($('[data-testid=add-task]'))
  h.env.nav.selectTab('home')
  await settle()
  await h.controller.startSession({ modeId: 'conversation', mic: 'phone' })
  await settle()
  const cancel = vi.fn()
  h.env.controller.dictate = () => ({ cancel, finish: vi.fn(), result: new Promise(() => {}) })
  h.env.nav.selectTab('today')
  await settle()
  await click($('[data-testid=begin-voice]'))
  expect(top().textContent).toContain('音声入力中です')
  h.env.nav.selectTab('home')
  await settle()
  expect(cancel).toHaveBeenCalledOnce()
})

it('§77 invalidates each review on glasses background even with phone visible', async () => {
  const { env } = await harness()
  let lifetime = new AbortController()
  Object.defineProperty(env.controller, 'voiceSignal', { get: () => lifetime.signal })
  env.controller.dictatePhone = () => ({
    cancel: vi.fn(),
    finish: vi.fn(),
    result: Promise.resolve({ text: '試験案' }),
  })
  await click($('[data-testid=tasks]'))
  await click($('[data-testid=add-task]'))
  for (let i = 0; i < 2; i++) {
    await click($('[data-testid=begin-voice]'))
    expect(top().textContent).toContain('試験案')
    lifetime.abort()
    lifetime = new AbortController()
    await settle()
    expect(top().textContent).not.toContain('試験案')
  }
})

describe('§90 first-day discovery', () => {
  it('explains six purposes without starting services, then recaps the choices', async () => {
    const h = await harness(configured({ onboarded: false }))
    const before = h.store.get().settings
    const calls = h.controller.calls.length
    for (const [i, label] of [
      '字幕のみで開始',
      '会話サポート',
      '翻訳を開始',
      '会話に質問・訂正',
      'AIとチャット',
      'やることを追加',
    ].entries()) {
      const group = $('ion-accordion-group')
      const topic = $('[data-testid=tour-' + i + ']').closest('ion-accordion')!
      expect(topic.querySelector('[slot=content]')?.textContent).toContain(label)
      await ion(group, 'ionChange', { value: String(i) })
      await ion(group, 'ionChange', { value: undefined })
    }
    expect(h.store.get().settings).toBe(before)
    expect(h.controller.calls).toHaveLength(calls)
    await click($('[data-testid=ob-start]'))
    for (let i = 0; i < 3; i++) await click($('[data-testid=ob-skip]'))
    expect(top().textContent).toContain('6件')
    expect(top().textContent).toContain('ヒントの出し方は3つ')
    await click($('[data-testid=ob-finish]'))
    expect(h.store.get().settings.firstDay).toBe(storage.localDay(Date.now()))
    expect($('[data-testid=first-day]')).toBeTruthy()
    await click($('[data-testid=first-day-dismiss]'))
    expect(h.store.get().settings.firstDay).toBeUndefined()
    expect(top().querySelector('[data-testid=first-day]')).toBeNull()
  })
  it('does not introduce a trial for an existing user', async () => {
    await harness()
    expect(top().querySelector('[data-testid=first-day]')).toBeNull()
  })
  it('expires on the next local day after backgrounding', async () => {
    const now = Date.now()
    await harness(configured({ firstDay: storage.localDay(now) }))
    expect($('[data-testid=first-day]')).toBeTruthy()
    window.dispatchEvent(new Event('pagehide'))
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 36 * 3600000)
    try {
      window.dispatchEvent(new Event('pageshow'))
      await settle()
      expect(top().querySelector('[data-testid=first-day]')).toBeNull()
    } finally {
      clock.mockRestore()
    }
  })
})

it('§90 retries failed setup and dismissal, then keeps the card dismissed across reload', async () => {
  const h = await harness(configured({ onboarded: false }))
  const write = vi.spyOn(h.kv, 'set').mockResolvedValueOnce(false)
  const close = $('[data-testid=ob-close]')
  close.click()
  close.click()
  await settle()
  expect(write).toHaveBeenCalledTimes(1)
  expect(top().dataset.modal).toBe('1')
  expect(h.store.get().settings.onboarded).toBe(false)
  await click(close)
  expect((await loadSettings(h.kv)).firstDay).toBe(storage.localDay(Date.now()))
  write.mockResolvedValueOnce(false)
  await click($('[data-testid=first-day-dismiss]'))
  expect($('[data-testid=first-day]')).toBeTruthy()
  await click($('[data-testid=first-day-dismiss]'))
  expect((await loadSettings(h.kv)).firstDay).toBeUndefined()
})

it('§90 hides tips during a live session and restores them after ending', async () => {
  const h = await harness(configured({ firstDay: storage.localDay(Date.now()) }))
  expect($('[data-testid=first-day]')).toBeTruthy()
  await click($('[data-testid=captions-shortcut]'))
  expect(top().querySelector('[data-testid=first-day]')).toBeNull()
  await h.controller.end()
  await settle()
  expect($('[data-testid=first-day]')).toBeTruthy()
})

it.each(['selfCheckStopping', 'micCloseError'] as const)('§90 hides the guide during %s', async (flag) => {
  const h = await harness(configured({ firstDay: storage.localDay(Date.now()) }))
  h.controller.setState({ [flag]: true })
  await settle()
  expect(top().querySelector('[data-testid=first-day]')).toBeNull()
  h.controller.setState({ [flag]: false })
  await settle()
  expect($('[data-testid=first-day]')).toBeTruthy()
})

it.each([
  [0, '音声認識のAPIキー'],
  [2, '外部で音声認識する場合は音声も送ります'],
  [1, '音声認識とヒント用AI'],
  [3, 'クイック操作用のAI'],
] as const)('§90 explains prerequisites for topic %i', async (index, required) => {
  await harness(configured({ onboarded: false }))
  const topic = $('[data-testid=tour-' + index + ']').closest('ion-accordion')!
  expect(topic.querySelector('[slot=content]')?.textContent).toContain(required)
})

it('§90 counts only opened Ionic topics once', async () => {
  await harness(configured({ onboarded: false }))
  const group = $('ion-accordion-group')
  for (const value of ['2', undefined, '2']) await ion(group, 'ionChange', { value })
  await click($('[data-testid=ob-start]'))
  for (let i = 0; i < 3; i++) await click($('[data-testid=ob-skip]'))
  expect(top().textContent).toContain('確認した使い方 1件')
  expect(top().textContent).toContain('外国語を訳したい')
})

it('returns to home after participant edit, with a link to rewrite and no automatic request', async () => {
  const h = await harness()
  await h.controller.startSession({ modeId: h.store.get().modes[0]!.id, mic: 'phone' })
  h.controller.tick()
  const id = h.controller.getState().live!.id
  await h.controller.end()
  await h.store.refreshSessions()
  await settle()
  await click($('[data-testid=participant-prompt] ion-button'))
  await vi.waitFor(() => expect($('[data-testid=add-person]')).toBeTruthy())
  await click($('[data-testid=add-person]'))
  await input($('[data-person="0"]'), '仮名')
  await ion($('[data-speech="0"]'), 'ionChange', { checked: true })
  await click($('[data-assign="0"]'))
  await click($('[data-testid=save-transcript]'))
  await vi.waitFor(() => expect(h.store.get().sessions?.find((s) => s.id === id)?.transcriptRevision).toBe(1))
  expect(top().querySelector('[data-testid=home-start]')).toBeTruthy()
  expect(top().querySelector('[data-testid=recap-generate]')).toBeNull()
  expect(await h.db.usage.count()).toBe(0)
  await vi.waitFor(() => expect($('[data-testid=speaker-recap-link]')).toBeTruthy())
  await click($('[data-testid=speaker-recap-link]'))
  await vi.waitFor(() => expect($('[data-testid=speaker-recap]')).toBeTruthy())
  expect($('[data-testid=recap-generate]').textContent).toContain('話者の変更を反映')
  await h.db.sessions.update(id, { speakerRecapPending: undefined })
  await vi.waitFor(() => expect(h.root.querySelector('[data-testid=speaker-recap-link]')).toBeNull())
})
