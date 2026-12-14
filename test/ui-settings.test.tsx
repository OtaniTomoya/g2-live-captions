// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import { activeLlm, SETTINGS_STORAGE_KEY } from '../src/config'
import { appendCue, appendSegments, createSession, finalizeSession, listSessions } from '../src/db'
import { LLM_EFFORT_UNSUPPORTED } from '../src/llm/check'
import { NOT_WHITELISTED_MESSAGE } from '../src/providers'
import { capError } from '../src/ui/settings'
import {
  $,
  byText,
  click,
  configured,
  disabled,
  errorOf,
  FAKE_LLM_KEY,
  FAKE_STT_KEY,
  harness,
  input,
  ion,
  settle,
  top,
} from './helpers/ui'

async function openLlmList(h: Awaited<ReturnType<typeof harness>>) {
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-llm"]'))
}

describe('設定 > AI provider records', () => {
  it('lists records with chips; the stored key is never rendered anywhere', async () => {
    const h = await harness()
    await openLlmList(h)
    expect($('[data-chip]').getAttribute('data-chip')).toBe('接続済み')
    await click($('[data-record]'))
    const key = $('[data-field="apiKey"]')
    expect(key.getAttribute('type')).toBe('password')
    expect(key.getAttribute('placeholder')).toBe('保存済み')
    expect(key.getAttribute('value') ?? '').toBe('')
    expect(document.documentElement.outerHTML).not.toContain(FAKE_LLM_KEY)
    expect(document.documentElement.outerHTML).not.toContain(FAKE_STT_KEY)
  })

  it('rejects a non-whitelisted origin inline and keeps 保存 disabled (A6)', async () => {
    const h = await harness()
    await openLlmList(h)
    await click($('[data-record]'))
    const save = $('[data-testid="save-provider"]')
    expect(disabled(save)).toBe(true) // not dirty
    await input($('[data-field="model"]'), 'other-model')
    expect(disabled(save)).toBe(false)
    await input($('[data-field="baseUrl"]'), 'https://evil.example.com/v1')
    expect(errorOf($('[data-field="baseUrl"]'))).toBe(NOT_WHITELISTED_MESSAGE)
    expect(disabled($('[data-testid="save-provider"]'))).toBe(true)
    expect(disabled($('[data-testid="test-provider"]'))).toBe(true)
    await input($('[data-field="baseUrl"]'), 'http://api.openai.com/v1')
    expect(errorOf($('[data-field="baseUrl"]'))).toBe('https:// で始まるURLを入力してください')
  })

  it('moving a record to another whitelisted origin drops its key and asks for a new one', async () => {
    const h = await harness()
    await openLlmList(h)
    await click($('[data-record]'))
    await input($('[data-field="baseUrl"]'), 'https://openrouter.ai/api/v1')
    expect(errorOf($('[data-field="apiKey"]'))).toBe('APIキーを入力してください')
    expect($('[data-field="apiKey"]').getAttribute('placeholder')).toBe('未設定')
    expect(disabled($('[data-testid="save-provider"]'))).toBe(true)
  })

  it('model empty → inline error, save disabled; fixing it enables save and persists via saveSettings', async () => {
    const h = await harness()
    await openLlmList(h)
    await click($('[data-record]'))
    await input($('[data-field="model"]'), '')
    expect(errorOf($('[data-field="model"]'))).toBe('モデル名を入力してください')
    expect(disabled($('[data-testid="save-provider"]'))).toBe(true)
    await input($('[data-field="model"]'), 'next-model')
    await click($('[data-testid="save-provider"]'))
    expect(activeLlm(h.store.get().settings)?.model).toBe('next-model')
    expect(JSON.parse(h.kv.data[SETTINGS_STORAGE_KEY] ?? '{}').llmProviders[0].model).toBe('next-model')
    expect(h.overlays.toasts.at(-1)?.message).toBe('保存しました')
  })

  it('adds a record from a preset, selects it, keeps the other key (I-122), then deletes it after confirm', async () => {
    const h = await harness()
    await openLlmList(h)
    h.overlays.chooseAnswers.push('openrouter')
    await click($('[data-testid="add-provider"]'))
    expect(h.store.get().settings.llmProviders).toHaveLength(1) // unsaved draft
    await input($('[data-field="model"]'), 'router-model')
    await input($('[data-field="apiKey"]'), 'sk-test-xxxx-router-1111')
    await click($('[data-testid="save-provider"]'))
    const s1 = h.store.get().settings
    expect(s1.llmProviders).toHaveLength(2)
    expect(s1.activeLlmId).toBe('llm-openai')
    expect(top().textContent).not.toContain('sk-test-xxxx-router-1111')
    await click($('[data-testid="select-provider"]'))
    const s2 = h.store.get().settings
    expect(activeLlm(s2)?.presetId).toBe('openrouter')
    expect(s2.llmProviders.find((r) => r.id === 'llm-openai')?.endpoint.apiKey).toBe(FAKE_LLM_KEY)
    h.overlays.confirmAnswers.push(false)
    await click($('[data-testid="delete-provider"]'))
    expect(h.store.get().settings.llmProviders).toHaveLength(2)
    await click($('[data-testid="delete-provider"]'))
    const s3 = h.store.get().settings
    expect(s3.llmProviders.map((r) => r.presetId)).toEqual(['openai'])
    expect(s3.activeLlmId).toBeNull()
  })

  it('connection test goes through the controller and reports a toast', async () => {
    const h = await harness()
    await openLlmList(h)
    await click($('[data-record]'))
    await click($('[data-testid="test-provider"]'))
    expect(h.controller.calls.some((c) => c.name === 'testLlm')).toBe(true)
    expect(h.overlays.toasts.at(-1)).toEqual({ message: '接続できました', tone: 'success' })
  })

  it('考える量 select (SPEC §8): five choices, default 最小, saved with the record; test note in the toast', async () => {
    const h = await harness()
    await openLlmList(h)
    await click($('[data-record]'))
    const sel = $('[data-field="reasoningEffort"]')
    expect(sel.getAttribute('label')).toBe('考える量')
    expect([...sel.querySelectorAll('ion-select-option')].map((o) => o.textContent)).toEqual([
      '自動（送らない）',
      '最小',
      '低',
      '中',
      '高',
    ])
    expect(activeLlm(h.store.get().settings)?.reasoningEffort).toBe('minimal')
    await ion(sel, 'ionChange', { value: 'high' })
    await click($('[data-testid="save-provider"]'))
    expect(activeLlm(h.store.get().settings)?.reasoningEffort).toBe('high')
    expect(JSON.parse(h.kv.data[SETTINGS_STORAGE_KEY] ?? '{}').llmProviders[0].reasoningEffort).toBe('high')
    h.controller.testLlm = async () => ({ ok: true, message: '接続できました', note: LLM_EFFORT_UNSUPPORTED })
    await click($('[data-testid="test-provider"]'))
    expect(h.overlays.toasts.at(-1)).toEqual({
      message: `接続できました（${LLM_EFFORT_UNSUPPORTED}）`,
      tone: 'success',
    })
  })

  it('STT page: language pinned needs a code; mic toggle writes settings', async () => {
    const h = await harness()
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-stt"]'))
    await ion($('[data-testid="mic-segment"]'), 'ionChange', { value: 'phone' })
    expect(h.store.get().settings.mic).toBe('phone')
    await click($('[data-record]'))
    await ion($('[data-field="languageMode"]'), 'ionChange', { value: 'pinned' })
    await input($('[data-field="pinnedLanguage"]'), '1x')
    expect(errorOf($('[data-field="pinnedLanguage"]'))).toBe('言語コードを入力してください（例: en）')
    expect(disabled($('[data-testid="save-provider"]'))).toBe(true)
    await input($('[data-field="pinnedLanguage"]'), 'en')
    await click($('[data-testid="save-provider"]'))
    expect(h.store.get().settings.sttProviders[0]?.languageMode).toBe('pinned')
  })
})

describe('設定 > モード', () => {
  async function openModes() {
    const h = await harness()
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-modes"]'))
    return h
  }

  it('custom mode: 16-char name limit and max 6 quick actions enforced before save', async () => {
    const h = await openModes()
    await click($('[data-testid="add-mode"]'))
    await input($('[data-field="name"]'), 'あ'.repeat(17))
    expect(errorOf($('[data-field="name"]'))).toBe('名前を1〜16文字で入力してください')
    expect(disabled($('[data-testid="save-mode"]'))).toBe(true)
    await input($('[data-field="name"]'), '面接'.repeat(8))
    expect(disabled($('[data-testid="save-mode"]'))).toBe(false)
    for (let i = 0; i < 5; i++) await click($('[data-testid="qa-add"]'))
    expect(disabled($('[data-testid="qa-add"]'))).toBe(true)
    // empty quick action label/prompt blocks save
    expect(errorOf($('[data-field="qa-label-1"]'))).toBe('ラベルを1〜8文字で入力してください')
    expect(disabled($('[data-testid="save-mode"]'))).toBe(true)
    for (let i = 1; i < 6; i++) {
      await input($(`[data-field="qa-label-${i}"]`), `操作${i}`)
      await input($(`[data-field="qa-prompt-${i}"]`), '短く答えてください')
    }
    await click($('[data-testid="save-mode"]'))
    const saved = h.store.get().modes.find((m) => m.name === '面接'.repeat(8))
    expect(saved?.quickActions).toHaveLength(6)
    expect(saved?.builtin).toBe(false)
  })

  it('built-in mode: only 保存しない editable (no prep note field); cannot be deleted', async () => {
    const h = await openModes()
    await click($('[data-mode="conversation"]'))
    expect(disabled($('[data-field="name"]'))).toBe(true)
    expect(disabled($('[data-cue="answer"]'))).toBe(true)
    expect(top().querySelector('[data-testid="delete-mode"]')).toBeNull()
    expect(top().querySelector('[data-field="prepNote"]')).toBeNull()
    expect(top().textContent).not.toContain('準備メモ')
    expect(disabled($('[data-field="noSave"]'))).toBe(false)
    await ion($('[data-field="noSave"]'), 'ionChange', { checked: true })
    await click($('[data-testid="save-mode"]'))
    expect(h.store.get().modes.find((m) => m.id === 'conversation')?.noSave).toBe(true)
  })

  it('reorder persists the new order', async () => {
    const h = await openModes()
    const before = h.store.get().modes.map((m) => m.id)
    let completed = false
    await ion($('[data-testid="mode-reorder"]'), 'ionReorderEnd', {
      from: 0,
      to: 2,
      complete: () => {
        completed = true
      },
    })
    await settle()
    expect(completed).toBe(true)
    const after = h.store.get().modes.map((m) => m.id)
    expect(after).toEqual([before[1], before[2], before[0], ...before.slice(3)])
  })
})

describe('費用上限 / データ削除 / 外観', () => {
  it('cap bounds come from SettingsSchema', () => {
    expect(capError('sessionCalls', '0')).toBe('1〜5000の整数を入力してください')
    expect(capError('sessionCalls', '1.5')).toBeDefined()
    expect(capError('dailyCalls', '20000')).toBeUndefined()
    expect(capError('cueMaxTokens', '')).toBeDefined()
  })

  it('data deletion needs confirm; then sessions, modes, settings and keys are gone', async () => {
    const h = await harness()
    await createSession(h.db, {
      id: 's1',
      modeId: 'conversation',
      modeName: '会話',
      startedAt: 1,
      endedAt: null,
      lastActiveAt: 1,
      state: {
        cueState: 'on',
        cuePausedUntil: null,
        summary: '',
        summarizedThrough: 0,
        recordingDesired: false,
        lastRecapAt: null,
        prepNote: '',
      },
      gaps: [],
      llmCalls: 0,
      costUsd: 0,
    })
    await appendSegments(h.db, [{ sessionId: 's1', at: 2, text: 'こんにちは', speaker: 'other' }], 2)
    await finalizeSession(h.db, 's1', 3)
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-data"]'))
    h.overlays.confirmAnswers.push(false)
    await click($('[data-testid="delete-all"]'))
    expect(await listSessions(h.db)).toHaveLength(1)
    expect(h.kv.data[SETTINGS_STORAGE_KEY]).toContain(FAKE_LLM_KEY)
    await click($('[data-testid="delete-all"]'))
    expect(h.overlays.confirms).toEqual(['すべてのデータを削除しますか', 'すべてのデータを削除しますか'])
    expect(await listSessions(h.db)).toHaveLength(0)
    expect(h.kv.data[SETTINGS_STORAGE_KEY]).toBe('')
    expect(JSON.stringify(h.store.get().settings)).not.toContain(FAKE_LLM_KEY)
    expect(h.store.get().settings.onboarded).toBe(false)
    expect(top().dataset.modal).toBe('1') // onboarding again
  })

  it('data deletion also drops an open session detail in the 会話 tab', async () => {
    const h = await harness()
    await createSession(h.db, {
      id: 's3',
      modeId: 'conversation',
      modeName: '会話',
      startedAt: 1,
      endedAt: null,
      lastActiveAt: 1,
      state: {
        cueState: 'on',
        cuePausedUntil: null,
        summary: '',
        summarizedThrough: 0,
        recordingDesired: false,
        lastRecapAt: null,
        prepNote: '',
      },
      gaps: [],
      llmCalls: 0,
      costUsd: 0,
    })
    await appendSegments(h.db, [{ sessionId: 's3', at: 2, text: '消えるべき発言', speaker: 'other' }], 2)
    await finalizeSession(h.db, 's3', 3)
    await h.store.refreshSessions()
    h.env.nav.selectTab('sessions')
    await settle()
    await click($('[data-session="s3"]'))
    expect($('[data-testid="detail-transcript"]').textContent).toContain('消えるべき発言')
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-data"]'))
    await click($('[data-testid="delete-all"]'))
    await click($('[data-testid="ob-close"]'))
    h.env.nav.selectTab('sessions')
    await settle()
    expect(top().textContent).not.toContain('消えるべき発言')
    expect($('[data-testid="sessions-empty"]')).toBeTruthy()
  })

  it('外観 radio saves the preference', async () => {
    const h = await harness()
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-appearance"]'))
    await ion($('[data-testid="appearance"]'), 'ionChange', { value: 'dark' })
    expect(h.store.get().settings.appearance).toBe('dark')
  })

  it('グラス表示 toggles save immediately', async () => {
    const h = await harness()
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-display"]'))
    await ion($('[data-field="hideOwnWords"]'), 'ionChange', { checked: true })
    await ion($('[data-testid="caption-width"]'), 'ionChange', { value: 'narrow' })
    await ion($('[data-field="clearAfterQuietSec"]'), 'ionChange', { value: 5 })
    const d = h.store.get().settings.display
    expect(d).toMatchObject({ hideOwnWords: true, captionWidth: 'narrow', clearAfterQuietSec: 5, cueWidth: 'wide' })
  })

  it('動作チェック: stops at the first failing stage with a fix', async () => {
    const s = configured()
    const h = await harness({ ...s, activeSttId: null })
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-selfcheck"]'))
    await click($('[data-testid="run-self-check"]'))
    await settle()
    expect($('[data-stage="settings"]').getAttribute('data-state')).toBe('fail')
    expect($('[data-stage="stt"]').getAttribute('data-state')).toBe('skipped')
    expect(top().textContent).toContain('音声認識の接続先を選んでください')
    expect(byText('もう一度実行', 'ion-button')).toBeTruthy()
  })

  it('debug log lines are redacted', async () => {
    const h = await harness(configured({ debugLog: true }))
    h.controller.setState({ log: [{ at: 0, source: 'llm', text: `401 Bearer ${FAKE_LLM_KEY}` }] })
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-debug"]'))
    const text = $('[data-testid="log-lines"]').textContent ?? ''
    expect(text).toContain('401')
    expect(text).not.toContain(FAKE_LLM_KEY)
  })
})

describe('session cues in detail', () => {
  it('appendCue rows render with labels', async () => {
    const h = await harness()
    await createSession(h.db, {
      id: 's2',
      modeId: 'conversation',
      modeName: '会話',
      startedAt: 1,
      endedAt: null,
      lastActiveAt: 1,
      state: {
        cueState: 'on',
        cuePausedUntil: null,
        summary: '',
        summarizedThrough: 0,
        recordingDesired: false,
        lastRecapAt: null,
        prepNote: '',
      },
      gaps: [],
      llmCalls: 3,
      costUsd: 0.034,
    })
    await appendCue(h.db, {
      sessionId: 's2',
      at: 5,
      kind: 'cue',
      label: '回答',
      text: '12%です',
      trigger: '何パーセント？',
      quiet: true,
    })
    await finalizeSession(h.db, 's2', 9)
    h.env.nav.selectTab('sessions')
    await h.store.refreshSessions()
    await settle()
    await click($('[data-session="s2"]'))
    await settle()
    expect($('[data-testid="session-cost"]').textContent).toBe('$0.03（3回）')
    await ion($('ion-segment'), 'ionChange', { value: 'cues' })
    const cues = $('[data-testid="detail-cues"]').textContent ?? ''
    expect(cues).toContain('［回答］')
    expect(cues).toContain('12%です')
    expect(cues).toContain('控えめ')
  })
})
