// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { options } from 'preact'
import { describe, expect, it, vi } from 'vitest'
import { activeLlm, type LlmRecord, loadSettings, putRecord, SETTINGS_STORAGE_KEY } from '../src/config'
import {
  AppDB,
  appendCue,
  appendSegments,
  createSession,
  finalizeSession,
  listSessions,
  localDay,
  takeDailyCall,
} from '../src/db'
import { actionMenuLabels, actionsMenu } from '../src/glasses/screen'
import { LLM_EFFORT_UNSUPPORTED } from '../src/llm/check'
import { BUILTIN_MODES, newCustomMode } from '../src/modes'
import { AGENT_ORIGINS, NOT_WHITELISTED_MESSAGE } from '../src/providers'
import { settingsDraft } from '../src/settings-draft'
import { REFUSAL } from '../src/status'
import { openStartSheet } from '../src/ui/home'
import { capError } from '../src/ui/settings'
import { AppStore, finishDeletion } from '../src/ui/store'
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
  memStore,
  settle,
  top,
} from './helpers/ui'

async function openLlmList(h: Awaited<ReturnType<typeof harness>>) {
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-llm"]'))
}

describe('設定 > AI provider records', () => {
  it('never offers a key input or connection test in the explicit development demo', async () => {
    const h = await harness()
    vi.spyOn(h.controller, 'demo', 'get').mockReturnValue(true)
    await openLlmList(h)
    await click($('[data-record]'))
    expect(document.body.textContent).toContain('デモでは接続先を変更')
    expect(document.querySelector('[data-field="apiKey"]')).toBeNull()
    expect(document.querySelector('[data-testid="test-provider"]')).toBeNull()
  })

  it('§145 keeps an old misplaced key out of the provider and override forms', async () => {
    const settings = configured()
    const r = settings.llmProviders[0]!
    r.model = FAKE_STT_KEY
    r.label = FAKE_STT_KEY
    settings.llmUse.summary.model = FAKE_STT_KEY
    const h = await harness(settings)
    await openLlmList(h)
    expect(document.body.textContent?.includes(FAKE_STT_KEY)).toBe(false)
    await click($('[data-record]'))
    for (const field of ['label', 'model'])
      expect($(`[data-field="${field}"]`).getAttribute('value')).not.toBe(FAKE_STT_KEY)
    expect(document.body.textContent?.includes(FAKE_STT_KEY)).toBe(false)
  })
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
    await input($('[data-field="model"]'), FAKE_STT_KEY)
    expect(errorOf($('[data-field="model"]'))).toContain('キー')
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

  it('drops an unsaved replacement key before testing or saving a new origin', async () => {
    const h = await harness()
    await openLlmList(h)
    await click($('[data-record]'))
    await input($('[data-field="apiKey"]'), 'draft-for-original')
    await input($('[data-field="baseUrl"]'), 'https://openrouter.ai/api/v1')
    expect(disabled($('[data-testid="test-provider"]'))).toBe(true)
    expect(disabled($('[data-testid="save-provider"]'))).toBe(true)
    expect(errorOf($('[data-field="apiKey"]'))).toBe('APIキーを入力してください')
    await input($('[data-field="apiKey"]'), 'replacement')
    await click($('[data-testid="save-provider"]'))
    expect(activeLlm(h.store.get().settings)?.endpoint).toMatchObject({
      apiKey: 'replacement',
      keyOrigin: 'https://openrouter.ai',
    })
  })

  it('warns before saving over a stored custom key as well as clearing the draft', async () => {
    const s = configured()
    const r = activeLlm(s) as LlmRecord
    const h = await harness(putRecord(s, 'llm', { ...r, presetId: 'custom' }))
    await openLlmList(h)
    await click($('[data-record]'))
    await input($('[data-field="apiKey"]'), 'replacement')
    await input($('[data-field="baseUrl"]'), 'https://openrouter.ai/api/v1')
    expect(top().textContent).toContain('入力中のキーを消去しました')
    expect(top().textContent).toContain('保存すると以前のキーも削除されます')
    expect(activeLlm(h.store.get().settings)?.endpoint.apiKey).toBe(FAKE_LLM_KEY)
    await input($('[data-field="baseUrl"]'), r.endpoint.baseUrl)
    expect(top().textContent).not.toContain('保存すると以前のキーも削除されます')
    expect($('[data-field="apiKey"]').getAttribute('placeholder')).toBe('保存済み')
  })

  it('warns and removes the saved custom key on an origin-only edit', async () => {
    const s = configured()
    const r = activeLlm(s) as LlmRecord
    const h = await harness(putRecord(s, 'llm', { ...r, presetId: 'custom' }))
    await openLlmList(h)
    await click($('[data-record]'))
    await input($('[data-field="baseUrl"]'), 'https://openrouter.ai/api/v1')
    expect(top().textContent).toContain('保存すると以前のキーは削除されます')
    expect(top().textContent).not.toContain('入力中のキーを消去しました')
    expect(disabled($('[data-testid="save-provider"]'))).toBe(false)
    await click($('[data-testid="save-provider"]'))
    expect(activeLlm(h.store.get().settings)?.endpoint).toEqual({
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: '',
      keyOrigin: '',
    })
    expect(top().textContent).not.toContain('保存すると以前のキーは削除されます')
  })

  it('keeps a custom draft key only across valid same-origin edits, including for keyless tests', async () => {
    const h = await harness()
    await openLlmList(h)
    h.overlays.chooseAnswers.push('custom')
    await click($('[data-testid="add-provider"]'))
    await input($('[data-field="model"]'), 'demo')
    const url = $('[data-field="baseUrl"]')
    await input(url, 'https://api.openai.com/v1')
    await input($('[data-field="apiKey"]'), 'draft')
    const tested: string[] = []
    h.controller.testLlm = async (r) => {
      tested.push(r.endpoint.apiKey)
      return { ok: true, message: '接続できました' }
    }
    await input(url, 'https://API.OPENAI.COM:443/other')
    await click($('[data-testid="test-provider"]'))
    await input(url, 'https://openrouter.ai/api/v1')
    expect(top().textContent).toContain('入力中のキーを消去しました')
    await click($('[data-testid="test-provider"]'))
    await input($('[data-field="apiKey"]'), 'another-draft')
    expect(top().textContent).not.toContain('入力中のキーを消去しました')
    await input(url, '')
    await input(url, 'https://openrouter.ai/api/v1')
    await click($('[data-testid="test-provider"]'))
    expect(tested).toEqual(['draft', '', ''])
    await click($('[data-testid="save-provider"]'))
    expect(h.store.get().settings.llmProviders.at(-1)?.endpoint).toMatchObject({ apiKey: '', keyOrigin: '' })
    expect(top().textContent).not.toContain('入力中のキーを消去しました')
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

  it('blocks a Todoist token before an unsaved provider test', async () => {
    const apiKey = 'a'.repeat(40)
    const h = await harness(configured({ todoist: { apiKey, generation: crypto.randomUUID() } }))
    await openLlmList(h)
    await click($('[data-record]'))
    await input($('[data-field="apiKey"]'), apiKey)
    expect(disabled($('[data-testid="test-provider"]'))).toBe(true)
    expect(disabled($('[data-testid="save-provider"]'))).toBe(true)
  })
  it('blocks testing and saving a stored bookmark token as an AI key', async () => {
    const apiKey = 'synthetic-bookmark-key'
    const h = await harness(
      configured({
        bookmarks: {
          raindrop: { service: 'raindrop', apiKey, origin: 'https://api.raindrop.io', revision: crypto.randomUUID() },
          karakeep: null,
        },
      }),
    )
    await openLlmList(h)
    await click($('[data-record]'))
    await input($('[data-field="apiKey"]'), apiKey)
    expect(disabled($('[data-testid="test-provider"]'))).toBe(true)
    expect(disabled($('[data-testid="save-provider"]'))).toBe(true)
  })
  it('connection test goes through the controller and reports a toast', async () => {
    const h = await harness()
    await openLlmList(h)
    await click($('[data-record]'))
    expect(top().textContent).toContain('接続テストも1日のAI呼び出しに1回分として数えます')
    await click($('[data-testid="test-provider"]'))
    expect(h.controller.calls.some((c) => c.name === 'testLlm')).toBe(true)
    expect(h.overlays.toasts.at(-1)).toEqual({ message: '接続できました', tone: 'success' })
  })

  it('record form has no 考える量 (set per use, SPEC §8.1); the record test sends 最小; test note in the toast', async () => {
    const h = await harness()
    await openLlmList(h)
    await click($('[data-record]'))
    expect(top().querySelector('[data-field="reasoningEffort"]')).toBeNull()
    let tested: LlmRecord | undefined
    h.controller.testLlm = async (r) => {
      tested = r
      return { ok: true, message: '接続できました', note: LLM_EFFORT_UNSUPPORTED }
    }
    await click($('[data-testid="test-provider"]'))
    expect(tested?.reasoningEffort).toBe('minimal')
    expect(h.overlays.toasts.at(-1)).toEqual({
      message: `接続できました（${LLM_EFFORT_UNSUPPORTED}）`,
      tone: 'success',
    })
  })

  it('用途ごとのAI (SPEC §8.1): 4 rows with defaults; a sheet saves record, model override and 考える量; test uses them', async () => {
    const base = configured()
    const other = { ...(base.llmProviders[0] as LlmRecord), id: 'llm-2', label: 'サブ', model: 'sub-model' }
    const h = await harness(putRecord(base, 'llm', other))
    await openLlmList(h)
    const rows = [...top().querySelectorAll<HTMLElement>('[data-use]')]
    expect(rows.map((r) => r.dataset.use)).toEqual(['cues', 'actions', 'summary', 'translate'])
    expect(rows.map((r) => r.querySelector('p')?.textContent)).toEqual([
      '既定のAI　test-model　考える量: 最小',
      '既定のAI　test-model　考える量: 低',
      '既定のAI　test-model　考える量: 中',
      '既定のAI　test-model　考える量: 最小',
    ])
    expect(top().textContent).toContain('即答が必要な用途は「最小」、正確さ優先は「中」以上')
    await click($('[data-use="summary"]'))
    expect(top().dataset.modal).toBe('1')
    expect(top().textContent).toContain('終了時の議事録')
    expect(top().textContent).toContain('「考える量」をAIに任せます')
    expect($('[data-field="use-effort"]').getAttribute('value')).toBe('medium')
    await ion($('[data-field="use-effort"]'), 'ionChange', { value: 'auto' })
    expect(top().textContent).not.toContain('終了時の議事録')
    for (const effort of ['minimal', 'low']) {
      await ion($('[data-field="use-effort"]'), 'ionChange', { value: effort })
      expect(top().textContent).toContain('初回から指定を試します')
      expect(top().textContent).toContain('送り直しません')
      expect(top().textContent).not.toContain('「考える量」をAIに任せます')
    }
    await ion($('[data-field="use-effort"]'), 'ionChange', { value: 'medium' })
    expect($('[data-field="use-model"]').getAttribute('placeholder')).toContain('test-model')
    expect(disabled($('[data-testid="use-save"]'))).toBe(true)
    await ion($('[data-field="use-record"]'), 'ionChange', { value: 'llm-2' })
    expect($('[data-field="use-model"]').getAttribute('placeholder')).toContain('sub-model')
    await ion($('[data-field="use-model"]'), 'ionInput', { value: FAKE_STT_KEY })
    expect(disabled($('[data-testid="use-save"]'))).toBe(true)
    expect(disabled($('[data-testid="use-test"]'))).toBe(true)
    await ion($('[data-field="use-model"]'), 'ionInput', { value: 'g2rm_' + 'a'.repeat(43) })
    expect(disabled($('[data-testid="use-save"]'))).toBe(true)
    expect(disabled($('[data-testid="use-test"]'))).toBe(true)
    expect(top().textContent).toContain('専用サービスのキー')
    await ion($('[data-field="use-model"]'), 'ionInput', { value: ' big-model ' })
    await ion($('[data-field="use-effort"]'), 'ionChange', { value: 'high' })
    let tested: LlmRecord | undefined
    h.controller.testLlm = async (r) => {
      tested = r
      return { ok: true, message: '接続できました' }
    }
    await click($('[data-testid="use-test"]'))
    expect(tested).toMatchObject({ id: 'llm-2', model: 'big-model', reasoningEffort: 'high' })
    await click($('[data-testid="use-save"]'))
    expect(h.store.get().settings.llmUse.summary).toEqual({ recordId: 'llm-2', model: 'big-model', effort: 'high' })
    expect(JSON.parse(h.kv.data[SETTINGS_STORAGE_KEY] ?? '{}').llmUse.summary.recordId).toBe('llm-2')
    expect(document.querySelector('[data-modal]')).toBeNull()
    expect($('[data-use="summary"] p').textContent).toBe('サブ　big-model　考える量: 高')
    // Back to the standard effort and default AI: stored as null (default).
    await click($('[data-use="summary"]'))
    await ion($('[data-field="use-record"]'), 'ionChange', { value: '' })
    await ion($('[data-field="use-model"]'), 'ionInput', { value: '' })
    await ion($('[data-field="use-effort"]'), 'ionChange', { value: 'medium' })
    await click($('[data-testid="use-save"]'))
    expect(h.store.get().settings.llmUse.summary).toEqual({ recordId: null, model: null, effort: null })
  })

  it('§137 saves a dedicated speech key without switching the active provider', async () => {
    const h = await harness(configured())
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-stt"]'))
    const old = h.store.get().settings.activeSttId
    h.overlays.chooseAnswers.push('realtime')
    await click($('[data-testid="add-provider"]'))
    expect(top().textContent).toContain('音声はOpenAIに送信')
    expect(top().textContent).toContain('料金')
    expect($('[data-field="baseUrl"]').hasAttribute('readonly')).toBe(true)
    expect($('[data-field="model"]').hasAttribute('readonly')).toBe(true)
    expect(disabled($('[data-testid="save-provider"]'))).toBe(true)
    await input($('[data-field="apiKey"]'), 'fixture')
    await ion($('[data-field="languageMode"]'), 'ionChange', { value: 'pinned' })
    await input($('[data-field="pinnedLanguage"]'), 'en-US')
    expect(disabled($('[data-testid="save-provider"]'))).toBe(true)
    await input($('[data-field="pinnedLanguage"]'), 'en')
    await click($('[data-testid="save-provider"]'))
    expect(h.store.get().settings.activeSttId).toBe(old)
    expect(h.store.get().settings.sttProviders.at(-1)).toMatchObject({
      model: 'gpt-live-transcribe',
      presetId: 'realtime',
      endpoint: { keyOrigin: 'wss://api.openai.com' },
    })
  })
  it.each([true, false])('saves Soniox separately from STT selection (active %s)', async (active) => {
    const h = await harness(active ? configured() : { ...configured(), activeSttId: null })
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-stt"]'))
    const old = h.store.get().settings.activeSttId
    h.overlays.chooseAnswers.push('soniox')
    await click($('[data-testid="add-provider"]'))
    expect(top().textContent).toContain('米国')
    expect($('[data-field="baseUrl"]').hasAttribute('readonly')).toBe(true)
    await input($('[data-field="apiKey"]'), 'fixture')
    await ion($('[data-field="languageMode"]'), 'ionChange', { value: 'multi' })
    expect(top().textContent).not.toContain('2つの言語')
    expect(top().textContent).toContain('無音の間')
    await ion($('[data-field="restrictLanguages"]'), 'ionChange', { checked: true })
    expect(disabled($('[data-testid="save-provider"]'))).toBe(true)
    expect(top().textContent).toContain('話す言語を選んでください')
    await ion($('[data-field="spokenLanguages"]'), 'ionChange', { value: ['ja', 'ko'] })
    await click($('[data-testid="save-provider"]'))
    expect(h.store.get().settings.sttProviders.at(-1)).toMatchObject({
      presetId: 'soniox',
      languageMode: 'multi',
      spokenLanguages: ['ja', 'ko'],
      restrictLanguages: true,
    })
    expect(h.store.get().settings.activeSttId).toBe(old)
    expect(JSON.parse(h.kv.data[SETTINGS_STORAGE_KEY] ?? '{}').sttProviders.at(-1).spokenLanguages).toEqual([
      'ja',
      'ko',
    ])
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

  it('reviews a generated mode before saving changes', async () => {
    const h = await openModes()
    const create = vi.fn(async () => ({ draft: { ...newCustomMode('proposal', 10), name: '商談' }, message: '確認' }))
    h.env.controller.generateMode = create
    await click($('[data-testid=mode-generate-open]'))
    expect(disabled($('[data-testid=mode-generate]'))).toBe(true)
    expect(top().textContent).toContain(new URL(activeLlm(h.store.get().settings)!.endpoint.baseUrl).origin)
    await input($('[data-testid=mode-description]'), '提案\u202e例')
    expect(top().textContent).toContain('制御文字')
    expect(disabled($('[data-testid=mode-generate]'))).toBe(true)
    await input($('[data-testid=mode-description]'), '提案をまとめる')
    await click($('[data-testid=mode-generate]'))
    expect(create).toHaveBeenCalledOnce()
    expect(top().textContent).toContain('AIが作成した案')
    expect(await h.db.modes.get('proposal')).toBeUndefined()
    expect(top().querySelector('[data-field="vaultAuto"]')).toBeNull()
    await input($('[data-field="name"]'), '提案')
    await click($('[data-testid=save-mode]'))
    expect((await h.db.modes.get('proposal'))?.name).toBe('提案')
    expect(h.store.get().settings.activeModeId).not.toBe('proposal')
  })
  it('requires a distinct generated mode and checks again at save time', async () => {
    const h = await openModes()
    const draft = { ...newCustomMode('proposal', 10), name: '会話', category: '基本' }
    h.env.controller.generateMode = async () => ({ draft, message: '確認' })
    await click($('[data-testid=mode-generate-open]'))
    await input($('[data-testid=mode-description]'), '提案')
    await click($('[data-testid=mode-generate]'))
    expect(top().textContent).toContain('同じ分類')
    expect(disabled($('[data-testid=save-mode]'))).toBe(true)
    await input($('[data-field="name"]'), '商談')
    await click($('[data-testid=save-mode]'))
    expect((await h.db.modes.get('proposal'))?.name).toBe('商談')
    await expect(h.store.saveMode({ ...draft, id: 'other', name: '商談' }, undefined, true)).rejects.toThrow()
    expect(await h.db.modes.get('other')).toBeUndefined()
  })
  it('cancels mode generation on tab departure and ignores double taps', async () => {
    const h = await openModes()
    let finish!: () => void
    const create = vi.fn(
      (_text: string, _signal: AbortSignal) =>
        new Promise<{ draft: ReturnType<typeof newCustomMode>; message: string }>((resolve) => {
          finish = () => resolve({ draft: newCustomMode('proposal', 10), message: '確認' })
        }),
    )
    h.env.controller.generateMode = create
    await click($('[data-testid=mode-generate-open]'))
    await input($('[data-testid=mode-description]'), '商談')
    const button = $('[data-testid=mode-generate]')
    button.click()
    button.click()
    await settle()
    expect(create).toHaveBeenCalledOnce()
    h.env.nav.selectTab('home')
    await settle()
    expect(create.mock.calls[0]?.[1].aborted).toBe(true)
    finish()
    await settle()
    h.env.nav.selectTab('settings')
    await settle()
    expect(top().textContent).not.toContain('AIが作成した案')
    expect(await h.db.modes.get('proposal')).toBeUndefined()
  })
  const reordering = (complete: (apply: boolean) => void) =>
    ion($('[data-testid="mode-reorder"]'), 'ionReorderEnd', { from: 0, to: 2, complete })

  it.each(['write', 'refresh'] as const)('keeps the draft on a mode save %s failure and retries once', async (at) => {
    const h = await openModes()
    await click($('[data-testid="add-mode"]'))
    await input($('[data-field="name"]'), '練習')
    const error = new DOMException('private-example', 'QuotaExceededError')
    if (at === 'write') vi.spyOn(h.db.modes, 'put').mockRejectedValueOnce(error)
    else vi.spyOn(h.db.modes, 'count').mockRejectedValueOnce(error)
    const save = () => click($('[data-testid="save-mode"]'))
    await save()
    await vi.waitFor(() => expect(h.overlays.toasts).toHaveLength(1))
    expect.soft(h.overlays.toasts[0]).toEqual({
      tone: 'danger',
      message: 'モードを保存できませんでした。もう一度お試しください。',
    })
    expect(h.store.get().modes).toEqual(BUILTIN_MODES)
    expect(await h.db.modes.count()).toBe(BUILTIN_MODES.length)
    expect(disabled($('[data-testid="save-mode"]'))).toBe(false)
    await save()
    await vi.waitFor(() => expect($('[data-testid="add-mode"]')).toBeTruthy())
    expect(h.store.get().modes.at(-1)?.name).toBe('練習')
    expect(await h.db.modes.count()).toBe(BUILTIN_MODES.length + 1)
  })

  async function customEditor(active = false) {
    const h = await openModes()
    await h.store.saveMode(newCustomMode('custom', 10))
    if (active) await h.store.update((s) => ({ ...s, activeModeId: 'custom' }))
    await vi.waitFor(() => expect($('[data-mode="custom"]')).toBeTruthy())
    await click($('[data-mode="custom"]'))
    return h
  }

  it.each(['write', 'refresh'] as const)('keeps a mode on delete %s failure, then allows deletion', async (at) => {
    const h = await customEditor(true)
    const error = new Error('内部情報 private-example', { cause: 'internal' })
    if (at === 'write') vi.spyOn(h.db.modes, 'delete').mockRejectedValueOnce(error)
    else vi.spyOn(h.db.modes, 'count').mockRejectedValueOnce(error)
    const del = () => click($('[data-testid="delete-mode"]'))
    await del()
    await vi.waitFor(() => expect(h.overlays.toasts).toHaveLength(1))
    expect.soft(h.overlays.toasts[0]).toEqual({
      tone: 'danger',
      message: 'モードを削除できませんでした。もう一度お試しください。',
    })
    expect(h.store.get().settings.activeModeId).toBe('custom')
    expect(h.store.get().modes.at(-1)?.id).toBe('custom')
    expect(await h.db.modes.get('custom')).toBeDefined()
    await del()
    await vi.waitFor(() => expect($('[data-testid="add-mode"]')).toBeTruthy())
    expect(await h.db.modes.get('custom')).toBeUndefined()
    expect(h.store.get().settings.activeModeId).toBe(BUILTIN_MODES[0]!.id)
    expect(h.overlays.toasts.at(-1)?.message).toBe('削除しました')
  })

  it.each(['write', 'refresh'] as const)('rolls back a mode reorder %s failure and retries', async (at) => {
    const h = await openModes()
    const complete = vi.fn()
    const error = 'private reorder details'
    if (at === 'write') {
      const update = h.db.modes.update.bind(h.db.modes)
      vi.spyOn(h.db.modes, 'update').mockImplementationOnce(update).mockRejectedValueOnce(error)
    } else vi.spyOn(h.db.modes, 'count').mockRejectedValueOnce(error)
    await reordering(complete)
    await vi.waitFor(() => expect(h.overlays.toasts).toHaveLength(1))
    expect(complete).toHaveBeenCalledWith(false)
    expect.soft(h.overlays.toasts[0]).toEqual({
      tone: 'danger',
      message: 'モードの並び順を保存できませんでした。もう一度並べ替えてください。',
    })
    expect(h.store.get().modes).toEqual(BUILTIN_MODES)
    expect(await h.db.modes.orderBy('order').toArray()).toEqual(BUILTIN_MODES)
    await reordering(complete)
    await vi.waitFor(() => expect(h.store.get().modes[2]?.id).toBe(BUILTIN_MODES[0]!.id))
    expect(await h.db.modes.orderBy('order').toArray()).toEqual(h.store.get().modes)
  })

  it.each(['false', 'throw'] as const)(
    'distinguishes a committed deletion from a failed selection save (%s)',
    async (failure) => {
      const h = await customEditor(true)
      const write = vi.spyOn(h.kv, 'set')
      if (failure === 'false') write.mockResolvedValueOnce(false)
      else write.mockRejectedValueOnce(new Error('private bridge details'))
      await click($('[data-testid="delete-mode"]'))
      await vi.waitFor(() => expect(h.overlays.toasts).toHaveLength(1))
      expect(h.overlays.toasts[0]).toEqual({
        tone: 'danger',
        message: 'モードは削除しました。開始時のモードを保存できませんでした。アプリを開き直してください。',
      })
      expect($('[data-testid="add-mode"]')).toBeTruthy()
      expect(top().querySelector('[data-mode="custom"]')).toBeNull()
      expect(await h.db.modes.get('custom')).toBeUndefined()
      h.env.nav.selectTab('home')
      await vi.waitFor(() => expect($('.lens-mode').textContent).toBe(BUILTIN_MODES[0]!.name))
      expect(JSON.parse(h.kv.data[SETTINGS_STORAGE_KEY]!).activeModeId).toBe('custom')
      const reopened = await AppStore.open(h.kv, h.db)
      expect(reopened.get().modes).toEqual(BUILTIN_MODES)
      expect(write).toHaveBeenCalledOnce()
    },
  )

  it('uses the visible default at Start after reopening with a missing saved selection', async () => {
    const h = await harness(configured({ activeModeId: 'removed' }))
    expect($('.lens-mode').textContent).toBe(BUILTIN_MODES[0]!.name)
    await click($('[data-testid="home-start"]'))
    expect($('[data-testid="start-modes"]').getAttribute('value')).toBe(BUILTIN_MODES[0]!.id)
    await click($('[data-testid="start-go"]'))
    expect(h.controller.calls[0]?.args[0]).toMatchObject({ modeId: BUILTIN_MODES[0]!.id })
    expect(h.store.get().settings.activeModeId).toBe(BUILTIN_MODES[0]!.id)
  })

  it('sees a deletion between mounting Start and the first paint even if saving the selection fails', async () => {
    const h = await customEditor(true)
    const afterPaint: Array<() => void> = []
    const schedule = options.requestAnimationFrame
    options.requestAnimationFrame = (fn) => afterPaint.push(fn)
    try {
      vi.spyOn(h.kv, 'set').mockResolvedValueOnce(false)
      const pending = h.store.deleteMode('custom')
      openStartSheet(h.env)
      expect($('[data-mode="custom"]')).toBeTruthy()
      expect(await pending).toBe('selectionFailed')
    } finally {
      if (schedule) options.requestAnimationFrame = schedule
      else delete options.requestAnimationFrame
      for (const fn of afterPaint) fn()
    }
    await settle()
    expect(top().querySelector('[data-mode="custom"]') === null).toBe(true)
    expect(disabled($('[data-testid="start-go"]'))).toBe(true)
    expect(top().textContent).toContain('モードを選び直してください')
  })

  it('preserves noSave if the same editor is reopened behind another write', async () => {
    const h = await customEditor()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const set = h.kv.set.bind(h.kv)
    vi.spyOn(h.kv, 'set').mockImplementationOnce(async (...args) => {
      await gate
      return set(...args)
    })
    const pending = h.store.update((s) => ({ ...s, appearance: 'dark' }))
    try {
      await ion($('[data-field="noSave"]'), 'ionChange', { checked: true })
      await click($('[data-testid="save-mode"]'))
      h.env.nav.pop()
      await click($('[data-mode="custom"]'))
      expect($('[data-field="name"]')).toBeTruthy()
      await input($('[data-field="name"]'), '練習')
      await click($('[data-testid="save-mode"]'))
    } finally {
      release()
      await pending
      await h.store.update((s) => s)
    }
    expect(await h.db.modes.get('custom')).toMatchObject({ name: '練習', noSave: true })
    expect(h.overlays.toasts.map((t) => t.tone)).toEqual(['success', 'success'])
    await vi.waitFor(() => expect(disabled($('[data-testid="save-mode"]'))).toBe(true))
    expect($('[data-field="noSave"]').hasAttribute('checked')).toBe(true)
  })

  it('explains a rejected edit behind a deletion without asking to retry it', async () => {
    const h = await customEditor()
    await input($('[data-field="name"]'), '練習')
    const deletion = h.store.deleteMode('custom')
    $('[data-testid="save-mode"]').click()
    await deletion
    await vi.waitFor(() =>
      expect(h.overlays.toasts[0]).toEqual({ tone: 'danger', message: 'このモードは削除されました。' }),
    )
    expect(await h.db.modes.get('custom')).toBeUndefined()
  })

  it('does not move another mode when a row above it is deleted during a drag', async () => {
    const h = await customEditor()
    h.env.nav.pop()
    const order = BUILTIN_MODES.map((m) => m.id)
    await h.store.reorderModes(['custom', ...order])
    await settle()
    const group = $('[data-testid="mode-reorder"]')
    await ion(group, 'ionReorderStart', {})
    await h.store.deleteMode('custom')
    await settle()
    const complete = vi.fn()
    await ion(group, 'ionReorderEnd', { from: 1, to: 3, complete })
    await h.store.update((s) => s)
    expect(complete).toHaveBeenCalledWith(false)
    expect((await h.db.modes.orderBy('order').toArray()).map((m) => m.id)).toEqual(order)
    expect(h.overlays.toasts[0]?.message).toContain('もう一度並べ替えてください')
  })

  it('rejects a stale drag queued behind a reorder but accepts a rename during a drag', async () => {
    const h = await openModes()
    const group = $('[data-testid="mode-reorder"]')
    const original = h.store.get().modes
    const ids = original.map((m) => m.id)
    const reversed = [...ids].reverse()
    await ion(group, 'ionReorderStart', {})
    const prior = h.store.reorderModes(reversed)
    await reordering(vi.fn())
    await prior
    await vi.waitFor(() => expect(h.overlays.toasts[0]?.message).toContain('もう一度並べ替えてください'))
    expect(h.store.get().modes.map((m) => m.id)).toEqual(reversed)
    await ion(group, 'ionReorderStart', {})
    await h.store.saveMode({ ...original[0]!, name: '変更' })
    await settle()
    await reordering(vi.fn())
    await vi.waitFor(() => expect(h.store.get().modes[2]?.id).toBe(reversed[0]))
    expect(h.store.get().modes.at(-1)?.name).toBe('変更')
    expect(h.overlays.toasts).toHaveLength(1)
  })

  it.each(['cues', 'actions'])('keeps overlapping %s edits when an editor is reopened', async (caseName) => {
    const h = await customEditor()
    const row = h.store.get().modes.at(-1)!
    const first = row.quickActions[0]!
    const second = { ...first, id: 'second', label: '次' }
    await h.store.saveMode({ ...row, quickActions: [first, second] })
    await settle()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const set = h.kv.set.bind(h.kv)
    vi.spyOn(h.kv, 'set').mockImplementationOnce(async (...args) => {
      await gate
      return set(...args)
    })
    const pending = h.store.update((s) => ({ ...s, appearance: 'dark' }))
    try {
      if (caseName === 'cues') await ion($('[data-cue="answer"]'), 'ionChange', { checked: false })
      else await click($('[data-testid="qa-remove-0"]'))
      await click($('[data-testid="save-mode"]'))
      h.env.nav.pop()
      await click($('[data-mode="custom"]'))
      if (caseName === 'cues') await ion($('[data-cue="followUp"]'), 'ionChange', { checked: false })
      else {
        await input($('[data-field="name"]'), '練習')
        await input($('[data-field="qa-label-1"]'), '続き')
      }
      await click($('[data-testid="save-mode"]'))
    } finally {
      release()
      await pending
      await h.store.update((s) => s)
    }
    const saved = await h.db.modes.get('custom')
    if (caseName === 'cues') expect(saved?.cueTypes).toMatchObject({ answer: false, followUp: false })
    else {
      expect(saved?.quickActions).toEqual([second])
      expect(saved?.name).toBe(row.name)
      expect(h.overlays.toasts.at(-1)?.message).toContain('クイック操作が変更されました')
      expect(disabled($('[data-testid="save-mode"]'))).toBe(true)
      expect($('[data-field="qa-label-1"]')).toHaveProperty('value', '続き')
      await click($('[data-testid="reload-actions"]'))
      expect(disabled($('[data-testid="save-mode"]'))).toBe(false)
      await click($('[data-testid="save-mode"]'))
      await vi.waitFor(async () =>
        expect(await h.db.modes.get('custom')).toMatchObject({ name: '練習', quickActions: [second] }),
      )
    }
  })

  it('requires a new choice if deletion commits while the Start sheet is open', async () => {
    const h = await customEditor(true)
    h.env.nav.selectTab('home')
    await settle()
    await click($('[data-testid="home-start"]'))
    const go = $('[data-testid="start-go"]')
    const group = $('[data-testid="start-modes"]')
    expect(group.getAttribute('value')).toBe('custom')
    vi.spyOn(h.db.modes, 'count').mockRejectedValueOnce(new Error())
    await expect(h.store.deleteMode('custom')).rejects.toThrow()
    expect(disabled(go)).toBe(false)
    expect(group.getAttribute('value')).toBe('custom')
    await h.store.deleteMode('custom')
    await vi.waitFor(() => expect(group.querySelector('[data-mode="custom"]')).toBeNull())
    expect(disabled(go)).toBe(true)
    expect(top().textContent).toContain('モードを選び直してください')
    await click(go)
    expect(h.controller.calls).toEqual([])
    await ion(group, 'ionChange', { value: 'lecture' })
    expect(disabled(go)).toBe(false)
    expect(top().textContent).not.toContain('モードを選び直してください')
    await click(go)
    expect(h.controller.calls[0]?.args[0]).toMatchObject({ modeId: 'lecture' })
  })

  it('does not commit a deleted Start choice or change the mic behind a queued deletion', async () => {
    const h = await customEditor(true)
    const before = h.store.get().settings.mic
    const deletion = h.store.deleteMode('custom')
    const save = h.env.store.saveMic(before === 'phone' ? 'glasses' : 'phone', 'custom')
    await expect(save).rejects.toThrow('モードを選び直してください')
    expect(await deletion).toBe('deleted')
    expect(h.store.get().pendingMic).toBeNull()
    const saved = { mic: before, activeModeId: BUILTIN_MODES[0]!.id }
    expect(h.store.get().settings).toMatchObject(saved)
    expect(JSON.parse(h.kv.data[SETTINGS_STORAGE_KEY]!)).toMatchObject(saved)
  })

  it('rejects stale edits and order changes queued behind a deletion', async () => {
    const h = await customEditor()
    const modes = h.store.get().modes
    const deletion = h.store.deleteMode('custom')
    const edit = h.store.saveMode({ ...modes.at(-1)!, name: '変更' })
    const move = h.store.reorderModes(modes.map((m) => m.id).reverse())
    const results = await Promise.allSettled([deletion, edit, move])
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'rejected'])
    expect(await h.db.modes.orderBy('order').toArray()).toEqual(BUILTIN_MODES)
    expect(h.store.get().modes).toEqual(BUILTIN_MODES)
  })

  it('finishes pending mode changes before a reset and rejects late ones', async () => {
    const h = await customEditor()
    const mode = newCustomMode('queued', 11)
    const save = h.env.store.saveMode(mode)
    const reset = h.store.deleteAll()
    await expect(h.env.store.saveMode(mode)).rejects.toThrow('データ削除前の画面')
    await Promise.all([save, reset])
    expect(h.store.get().modes).toEqual(BUILTIN_MODES)
    expect(await h.db.modes.orderBy('order').toArray()).toEqual(BUILTIN_MODES)
  })

  it('keeps an untouched editor clean when a reorder completes', async () => {
    const h = await customEditor()
    const save = $('[data-testid="save-mode"]')
    expect(disabled(save)).toBe(true)
    await h.store.reorderModes(
      h.store
        .get()
        .modes.map((m) => m.id)
        .reverse(),
    )
    await settle()
    expect(disabled(save)).toBe(true)
    await input($('[data-field="name"]'), '変更')
    expect(disabled(save)).toBe(false)
  })

  it('keeps the new order when an earlier view submits a mode edit behind a reorder', async () => {
    const h = await customEditor()
    const modes = h.store.get().modes
    const order = modes.map((m) => m.id).reverse()
    const reorder = h.store.reorderModes(order)
    const edit = h.store.saveMode({ ...modes.at(-1)!, name: '変更' })
    await Promise.all([reorder, edit])
    expect(h.store.get().modes.map((m) => m.id)).toEqual(order)
    expect(await h.db.modes.get('custom')).toMatchObject({ name: '変更', order: 0 })
  })

  it.each(['delete', 'reorder'])('retains the expired screen refusal on %s', async (op) => {
    const h = await customEditor()
    const expired = h.store.forScreens(() => false)
    if (op === 'delete') {
      vi.spyOn(h.env.store, 'deleteMode').mockImplementationOnce(expired.deleteMode)
      await click($('[data-testid="delete-mode"]'))
    } else {
      h.env.nav.pop()
      vi.spyOn(h.env.store, 'reorderModes').mockImplementationOnce(expired.reorderModes)
      await reordering(vi.fn())
    }
    expect(h.overlays.toasts).toEqual([{ tone: 'danger', message: 'データ削除前の画面からは変更できません。' }])
    expect(await h.db.modes.orderBy('order').toArray()).toEqual(h.store.get().modes)
  })

  it('locks all edit actions during confirmation and releases them on cancel', async () => {
    const h = await customEditor()
    await input($('[data-field="name"]'), '練習')
    let cancel!: () => void
    vi.spyOn(h.overlays, 'confirm').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          cancel = () => resolve(false)
        }),
    )
    const buttons = ['delete-mode', 'duplicate-mode', 'save-mode'].map((id) => $(`[data-testid="${id}"]`))
    const fields = [
      ...top().querySelectorAll<HTMLElement>(
        'ion-input,ion-textarea,ion-toggle,ion-select,[data-testid="mode-files"],[data-testid^="qa-remove-"],[data-testid="qa-add"]',
      ),
    ]
    expect(fields.length).toBeGreaterThan(10)
    await click(buttons[0]!)
    expect(buttons.map(disabled)).toEqual([true, true, true])
    expect(fields.every(disabled)).toBe(true)
    cancel()
    await vi.waitFor(() => expect(buttons.map(disabled)).toEqual([false, false, false]))
    expect(fields.some(disabled)).toBe(false)
  })

  it('preserves the expired-screen message while suppressing arbitrary storage text', async () => {
    const h = await openModes()
    await click($('[data-testid="add-mode"]'))
    const expired = h.store.forScreens(() => false)
    vi.spyOn(h.env.store, 'saveMode').mockImplementationOnce(expired.saveMode)
    await click($('[data-testid="save-mode"]'))
    expect(h.overlays.toasts).toEqual([{ tone: 'danger', message: 'データ削除前の画面からは変更できません。' }])
    expect(await h.db.modes.count()).toBe(BUILTIN_MODES.length)
  })

  it('submits a mode save once and never closes a later editor', async () => {
    const h = await openModes()
    await click($('[data-testid="add-mode"]'))
    const original = h.env.store.saveMode
    let release!: () => void
    const waiting = new Promise<void>((resolve) => {
      release = resolve
    })
    const save = vi.spyOn(h.env.store, 'saveMode').mockImplementation(async (m) => {
      await waiting
      return original(m)
    })
    const button = $('[data-testid="save-mode"]')
    button.click()
    button.click()
    h.env.nav.pop()
    await click($('[data-mode="lecture"]'))
    const other = top()
    release()
    await vi.waitFor(() => expect(h.overlays.toasts.length).toBe(save.mock.calls.length))
    expect.soft(save).toHaveBeenCalledOnce()
    expect(top() === other).toBe(true)
  })

  it('confirms a mode deletion once, and closes only its own tab’s editor after a slow selection write', async () => {
    const h = await customEditor(true)
    let finish!: (ok: boolean) => void
    const write = vi.spyOn(h.kv, 'set').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    const button = $('[data-testid="delete-mode"]')
    button.click()
    button.click()
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce())
    h.env.nav.selectTab('home')
    h.env.nav.push(<div>別の画面</div>)
    await settle()
    finish(false)
    await vi.waitFor(() => expect(h.overlays.toasts.length).toBe(h.overlays.confirms.length))
    expect.soft(h.overlays.confirms).toHaveLength(1)
    expect.soft(top().textContent).toContain('別の画面')
    h.env.nav.selectTab('settings')
    await vi.waitFor(() => expect($('[data-testid="add-mode"]')).toBeTruthy())
  })

  it('accepts one mode reorder while waiting and always cancels the tentative Ionic moves', async () => {
    const h = await openModes()
    const complete = vi.fn()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const move = vi.spyOn(h.env.store, 'reorderModes').mockImplementation(async (ids) => {
      await gate
      await h.store.reorderModes(ids)
    })
    const first = reordering(complete)
    const second = reordering(complete)
    await Promise.all([first, second])
    expect(disabled($('[data-testid="mode-reorder"]'))).toBe(true)
    release()
    await vi.waitFor(() => expect(h.store.get().modes[2]?.id).toBe(BUILTIN_MODES[0]!.id))
    await vi.waitFor(() => expect(disabled($('[data-testid="mode-reorder"]'))).toBe(false))
    expect(complete.mock.calls).toEqual([[false], [false]])
    expect(move).toHaveBeenCalledOnce()
  })

  it('uses the first action edited on the phone in a new mode’s glasses menu', async () => {
    const h = await openModes()
    await click($('[data-testid="add-mode"]'))
    await input($('[data-field="name"]'), '手順の確認')
    await input($('[data-field="qa-label-0"]'), '次の手順')
    await input($('[data-field="qa-prompt-0"]'), '次にすることを一つ挙げてください。')
    await click($('[data-testid="save-mode"]'))
    const saved = await vi.waitFor(() => {
      const mode = h.store.get().modes.find((m) => m.name === '手順の確認')
      if (!mode) throw new Error('missing saved mode')
      return mode
    })
    expect(actionMenuLabels(actionsMenu(saved, ''))[0]).toBe('次の手順')
  })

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

  it('built-in mode: 保存しない and optional name search editable (no prep note field); cannot be deleted', async () => {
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
    await vi.waitFor(() => expect(h.store.get().modes.find((m) => m.id === 'conversation')?.noSave).toBe(true))
    expect((await h.db.modes.get('conversation'))?.noSave).toBe(true)
  })

  it('requires saved reference permission and does not copy it', async () => {
    const h = await openModes()
    await click($('[data-mode="conversation"]'))
    const toggle = $('[data-field="useReferences"]')
    expect(toggle.hasAttribute('checked')).toBe(false)
    await ion(toggle, 'ionChange', { checked: true })
    await click($('[data-testid="save-mode"]'))
    await vi.waitFor(() => expect(h.store.get().modes.find((m) => m.id === 'conversation')?.useReferences).toBe(true))
    expect((await h.db.modes.get('conversation'))?.useReferences).toBe(true)
    await click($('[data-testid="duplicate-mode"]'))
    await click($('[data-testid="save-mode"]'))
    await vi.waitFor(() => expect(h.store.get().modes.find((m) => !m.builtin)?.useReferences).toBe(false))
  })
  it.each(['allow', 'deny', 'cover'])('§217 vault permission %s', async (kind) => {
    const h = await openModes()
    await click($('[data-mode="conversation"]'))
    const confirm = vi.spyOn(h.overlays, 'confirm').mockImplementationOnce(async () => {
      if (kind === 'cover') top().dispatchEvent(new Event('ionViewWillLeave'))
      return kind !== 'deny'
    })
    await ion($('[data-field="vaultAuto"]'), 'ionChange', { checked: true })
    await click($('[data-testid="save-mode"]'))
    expect(confirm).toHaveBeenCalledOnce()
    expect(confirm.mock.calls[0]![0].message).toContain('端末内')
    expect(!!(await h.db.modes.get('conversation'))?.vaultAuto).toBe(kind === 'allow')
    if (kind !== 'allow') return
    await click($('[data-testid="duplicate-mode"]'))
    await click($('[data-testid="save-mode"]'))
    expect(h.store.get().modes.find((m) => !m.builtin)?.vaultAuto).toBeUndefined()
  })
  it('§217 clears permission even when no-save is turned off again', async () => {
    const h = await openModes()
    await click($('[data-mode="conversation"]'))
    h.overlays.confirmAnswers.push(true)
    await ion($('[data-field="vaultAuto"]'), 'ionChange', { checked: true })
    await click($('[data-testid="save-mode"]'))
    expect((await h.db.modes.get('conversation'))?.vaultAuto?.mode).toBe('conversation')
    await ion($('[data-field="noSave"]'), 'ionChange', { checked: true })
    await ion($('[data-field="noSave"]'), 'ionChange', { checked: false })
    await click($('[data-testid="save-mode"]'))
    expect((await h.db.modes.get('conversation'))?.vaultAuto).toBeUndefined()
  })
  it.each(['allow', 'deny', 'cover', 'replace'])('Hindsight permission and duplication %s', async (kind) => {
    const accept = kind === 'allow'
    const hosts = (await import('../src/providers')).HINDSIGHT_ORIGINS as Set<string>
    const site = 'https://memory.invalid'
    const saved = [...hosts]
    hosts.add(site)
    vi.stubGlobal('origin', 'https://app.invalid')
    try {
      const h = await openModes()
      const revision = crypto.randomUUID()
      const apiKey = 'hsk_' + 'abcd'.repeat(8)
      await h.store.update((s) => ({ ...s, hindsight: { origin: site, revision, apiKey, bank: 'demo' } }))
      await settle()
      await click($('[data-mode="conversation"]'))
      const confirm = vi.spyOn(h.overlays, 'confirm').mockImplementationOnce(async () => {
        if (kind === 'cover') top().dispatchEvent(new Event('ionViewWillLeave'))
        if (kind === 'replace') await h.store.update((s) => ({ ...s, hindsight: null }))
        return kind !== 'deny'
      })
      await ion($('[data-field="hindsight"]'), 'ionChange', { checked: true })
      await click($('[data-testid="save-mode"]'))
      expect(confirm).toHaveBeenCalledOnce()
      expect(confirm.mock.calls[0]![0].message).toContain(site)
      expect(confirm.mock.calls[0]![0].message).not.toContain(apiKey)
      expect((await h.db.modes.get('conversation'))?.hindsight?.revision).toBe(accept ? revision : undefined)
      if (!accept) return
      await click($('[data-testid="duplicate-mode"]'))
      await click($('[data-testid="save-mode"]'))
      expect(h.store.get().modes.find((m) => !m.builtin)?.hindsight).toBeUndefined()
    } finally {
      hosts.clear()
      for (const host of saved) hosts.add(host)
      vi.unstubAllGlobals()
    }
  })
  it.each([false, true])('§136 explicit mode routing permission %s', async (accept) => {
    const h = await openModes()
    const id = crypto.randomUUID()
    await h.store.update((s) => ({
      ...s,
      agents: [
        {
          id,
          kind: 'model',
          label: '試験',
          model: 'example',
          endpoint: {
            baseUrl: 'https://api.openai.com/v1',
            keyOrigin: 'https://api.openai.com',
            apiKey: 'synthetic-mode-test',
          },
        },
      ],
    }))
    await settle()
    await click($('[data-mode="conversation"]'))
    const confirm = vi.spyOn(h.overlays, 'confirm').mockResolvedValueOnce(accept)
    await ion($('[data-field="cueAgent"]'), 'ionChange', { value: id })
    await click($('[data-testid="save-mode"]'))
    expect(confirm).toHaveBeenCalledOnce()
    expect(confirm.mock.calls[0]![0].message).toContain('api.openai.com')
    expect(confirm.mock.calls[0]![0].message).not.toContain('synthetic-mode-test')
    const m = await h.db.modes.get('conversation')
    expect(m?.cueAgent?.id).toBe(accept ? id : undefined)
    expect(m?.actionAgent).toBeUndefined()
    if (!accept) return
    await click($('[data-testid="duplicate-mode"]'))
    await click($('[data-testid="save-mode"]'))
    expect(h.store.get().modes.find((m) => !m.builtin)?.cueAgent).toBeUndefined()
  })
  it('requires explicit name search opt-in and clears it when duplicating', async () => {
    const h = await openModes()
    await click($('[data-mode="conversation"]'))
    expect(top().textContent).toContain('未公開')
    expect($('[data-field="namedLookup"]').hasAttribute('checked')).toBe(false)
    await ion($('[data-field="namedLookup"]'), 'ionChange', { checked: true })
    await click($('[data-testid="save-mode"]'))
    await vi.waitFor(() => expect(h.store.get().modes.find((m) => m.id === 'conversation')?.namedLookup).toBe(true))
    await click($('[data-testid="duplicate-mode"]'))
    expect($('[data-field="namedLookup"]').hasAttribute('checked')).toBe(false)
    await click($('[data-testid="save-mode"]'))
    await vi.waitFor(() => expect(h.store.get().modes.find((m) => !m.builtin)?.namedLookup).toBe(false))
  })
  it('reorder persists the new order', async () => {
    const h = await openModes()
    expect(top().textContent).toContain('分類ごと')
    expect(top().textContent).toContain('「字幕のみ」の次に「翻訳」')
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
  it('I-147 shows the daily count while its price is unavailable and clears stale estimates', async () => {
    const h = await harness()
    const day = localDay(Date.now())
    await h.db.usage.put({ day, llmCalls: 2, costUsd: 0 })
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-caps"]'))
    const row = () => byText('AI費用（概算）', 'ion-label').closest('ion-item')?.textContent
    await vi.waitFor(() => expect($('[data-testid="usage-today"]').textContent).toMatch(/^2 \/ /))
    expect.soft(row()).toContain('確認できません')
    expect.soft(top().textContent).not.toContain('$')
    expect.soft(top().textContent).toContain('各サービス')
    await h.db.usage.put({ day, llmCalls: 2, costUsd: null, estimate: { epoch: 'sample', priced: 1, subtotal: 0.03 } })
    await vi.waitFor(() => expect(row()).toContain('判明分 $0.03（不明1件）'))
    await h.db.usage.put({ day, llmCalls: 2, costUsd: 0.001 })
    await vi.waitFor(() => expect(row()).toContain('$0.01未満'))
    await takeDailyCall(h.db, Date.now, () => 3)
    await vi.waitFor(() => expect($('[data-testid="usage-today"]').textContent).toMatch(/^3 \/ /))
    expect(row()).toContain('確認できません')
  })

  it('shows an unavailable usage counter without displaying a storage exception', async () => {
    const h = await harness()
    h.env.nav.selectTab('settings')
    await settle()
    vi.spyOn(h.db.usage, 'get').mockRejectedValueOnce(new Error('private usage details'))
    await click($('[data-testid="nav-caps"]'))
    await settle()
    expect($('[data-testid="usage-today"]').textContent).toContain('確認できません')
    expect(document.body.textContent).not.toContain('private usage details')
  })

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
    await h.db.folders.add({ id: 'f', name: '仕事', key: '仕事' })
    await h.db.tasks.add({
      id: 't',
      title: '整理',
      category: '個人',
      createdAt: 1,
      revision: 1,
      status: 'open',
      due: null,
      urgent: false,
    })
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-data"]'))
    h.overlays.confirmAnswers.push(false)
    await click($('[data-testid="delete-all"]'))
    const notice = Array.from(top().querySelectorAll('ion-label')).find((label) =>
      label.textContent?.includes('フォルダ'),
    )
    expect(notice?.style.whiteSpace).toBe('normal')
    for (const message of [top().textContent, h.overlays.confirmMessages.at(-1)]) {
      expect(message).toContain('フォルダ')
      expect(message).toContain('やること（議事録から追加したものと自分で追加したもの）')
    }
    expect(await h.db.folders.count()).toBe(1)
    expect(await h.db.tasks.count()).toBe(1)
    expect(await listSessions(h.db)).toHaveLength(1)
    expect(h.kv.data[SETTINGS_STORAGE_KEY]).toContain(FAKE_LLM_KEY)
    await click($('[data-testid="delete-all"]'))
    await vi.waitFor(() => $('[data-testid=ob-close]'))
    expect(h.overlays.confirms).toEqual(['すべてのデータを削除しますか', 'すべてのデータを削除しますか'])
    expect(await listSessions(h.db)).toHaveLength(0)
    expect(await h.db.folders.count()).toBe(0)
    expect(await h.db.tasks.count()).toBe(0)
    expect(JSON.parse(h.kv.data[SETTINGS_STORAGE_KEY] ?? '{}')).toEqual({ version: 2, resetId: expect.any(String) })
    expect(JSON.stringify(h.store.get().settings)).not.toContain(FAKE_LLM_KEY)
    expect(h.store.get().settings.onboarded).toBe(false)
    expect(top().dataset.modal).toBe('1') // onboarding again
  })

  async function deletionPage() {
    const h = await harness(configured({ debugLog: true }))
    await h.store.saveMode(newCustomMode('custom-before-reset', 10))
    await h.db.usage.put({ day: '2030-01-01', llmCalls: 2, costUsd: 0 })
    h.controller.setState({
      log: [{ source: 'test', at: 1, text: 'diagnostic' }],
      selfCheck: { phrase: '架空のチェック結果', stages: [], done: true },
    })
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid=nav-data]'))
    return h
  }

  it('deletion clears diagnostics, check results and drafts without reading modes after the erase', async () => {
    const h = await deletionPage()
    const previous = h.store.get().settings
    const oldPage = h.env.store
    const count = vi.spyOn(h.db.modes, 'count').mockRejectedValueOnce(new Error('private mode error'))
    await click($('[data-testid=delete-all]'))
    const close = await vi.waitFor(() => $('[data-testid=ob-close]'))
    expect(count).not.toHaveBeenCalled()
    expect(h.controller.getState()).toMatchObject({ selfCheck: null, log: [] })
    expect(JSON.parse(h.kv.data[SETTINGS_STORAGE_KEY] ?? '{}')).toEqual({ version: 2, resetId: expect.any(String) })
    expect(h.store.get().modes).toEqual(BUILTIN_MODES)
    expect(await h.db.usage.count()).toBe(0)
    expect(await h.db.modes.get('custom-before-reset')).toBeUndefined()
    await expect(oldPage.update(() => previous)).rejects.toThrow()
    await expect(oldPage.saveMode(newCustomMode('revived', 10))).rejects.toThrow()
    await expect(oldPage.deleteMode(BUILTIN_MODES[0]!.id)).rejects.toThrow()
    expect(await h.db.modes.get('revived')).toBeUndefined()
    await click(close)
    await vi.waitFor(() => $('[data-testid=home-start]'))
    expect(h.store.get().settings.onboarded).toBe(true)
    expect(h.kv.data[SETTINGS_STORAGE_KEY]).not.toContain(FAKE_LLM_KEY)
    expect(h.kv.data[SETTINGS_STORAGE_KEY]).not.toContain(FAKE_STT_KEY)
  })

  it('retry after a failed deletion request write never reports success or clears just the keys', async () => {
    const h = await deletionPage()
    vi.spyOn(h.db.deletion, 'add').mockRejectedValueOnce(new Error('private failure'))
    await click($('[data-testid=delete-all]'))
    const retry = await vi.waitFor(() => byText('再試行', 'ion-button', h.root))
    expect(document.body.textContent).toContain('削除の準備ができませんでした')
    expect(document.body.textContent).not.toContain('private')
    expect(await h.db.deletion.count()).toBe(0)
    expect(await h.db.usage.count()).toBe(1)
    expect(h.kv.data[SETTINGS_STORAGE_KEY]).toContain(FAKE_LLM_KEY)
    await click(retry)
    await vi.waitFor(() => expect(document.querySelector('[data-testid=ob-close]')).toBeTruthy())
    expect(await h.db.deletion.count()).toBe(0)
    expect(await h.db.usage.count()).toBe(0)
    expect(h.kv.data[SETTINGS_STORAGE_KEY]).not.toContain(FAKE_LLM_KEY)
  })

  it.each(['unknown', 'applied'])(
    'an unconfirmed settings clear (%s) discards old memory and holds starts until retry',
    async (outcome) => {
      const h = await deletionPage()
      const set = h.kv.set.bind(h.kv)
      vi.spyOn(h.kv, 'set').mockImplementationOnce(async (key, value) => {
        if (outcome === 'applied') await set(key, value)
        return false
      })
      await click($('[data-testid=delete-all]'))
      const retry = await vi.waitFor(() => byText('再試行', 'ion-button', h.root))
      expect(document.body.textContent).toContain('設定とキーの削除を確認できません')
      expect(document.querySelector('[data-testid=ob-close], ion-tabs')).toBeNull()
      expect(h.overlays.toasts.map((t) => t.message)).not.toContain('スマホ内のデータを削除しました')
      expect(JSON.stringify(h.store.get())).not.toContain(FAKE_LLM_KEY)
      expect(await h.db.usage.count()).toBe(1)
      await expect(h.store.update((s) => ({ ...s, appearance: 'dark' }))).rejects.toThrow()
      await expect(h.controller.startSession({ modeId: 'conversation', mic: 'phone' })).rejects.toThrow(
        REFUSAL.deleting,
      )
      await click(retry)
      await vi.waitFor(() => expect(document.querySelector('[data-testid=ob-close]')).toBeTruthy())
      expect(JSON.parse(h.kv.data[SETTINGS_STORAGE_KEY] ?? '{}')).toEqual({ version: 2, resetId: expect.any(String) })
      expect(await h.db.usage.count()).toBe(0)
      expect(h.controller.getState()).toMatchObject({ selfCheck: null, log: [] })
    },
  )

  it('mode seeding failure rolls back the database clear but cannot bring credentials back', async () => {
    const h = await deletionPage()
    vi.spyOn(h.db.modes, 'bulkPut').mockRejectedValueOnce(new Error('private mode write'))
    await click($('[data-testid=delete-all]'))
    await vi.waitFor(() => expect(document.body.textContent).toContain('設定とキーは削除しました'))
    expect(document.body.textContent).not.toContain('private')
    expect(h.overlays.toasts.map((t) => t.message).join()).not.toContain('private')
    expect(JSON.parse(h.kv.data[SETTINGS_STORAGE_KEY] ?? '{}')).toEqual({ version: 2, resetId: expect.any(String) })
    expect(JSON.stringify(h.store.get())).not.toContain(FAKE_LLM_KEY)
    expect(await h.db.modes.get('custom-before-reset')).toBeTruthy()
    expect((await h.db.deletion.get('all'))?.id).toBe(JSON.parse(h.kv.data[SETTINGS_STORAGE_KEY] ?? '{}').resetId)
    expect(await h.db.usage.count()).toBe(1)
    await expect(h.store.update(() => configured())).rejects.toThrow()
    byText('再試行', 'ion-button', document).click()
    expect(document.body.textContent).not.toContain('削除はまだ始まっていません')
    await vi.waitFor(() => expect(document.querySelector('[data-testid=ob-close]')).toBeTruthy())
    expect(await h.db.usage.count()).toBe(0)
    expect(await h.db.modes.get('custom-before-reset')).toBeUndefined()
    expect(h.store.get().modes).toEqual(BUILTIN_MODES)
    expect(await h.db.deletion.count()).toBe(0)
    expect(JSON.parse(h.kv.data[SETTINGS_STORAGE_KEY] ?? '{}')).toEqual({ version: 2, resetId: expect.any(String) })
  })

  it('reloads if a different request was recorded before retrying a failed deletion request write', async () => {
    const h = await deletionPage()
    vi.spyOn(h.db.deletion, 'add').mockRejectedValueOnce(new Error('private'))
    const write = vi.spyOn(h.kv, 'set')
    await click($('[data-testid=delete-all]'))
    await vi.waitFor(() => expect(document.body.textContent).toContain('削除の準備ができませんでした'))
    await h.db.deletion.add({ scope: 'all', id: '1-2-3-4' })
    await click(byText('再試行', 'ion-button', document))
    await vi.waitFor(() => expect(document.body.textContent).toContain('再読み込み'))
    expect((await h.db.deletion.get('all'))?.id).toBe('1-2-3-4')
    expect(await h.db.usage.count()).toBe(1)
    expect(write).not.toHaveBeenCalled()
  })

  it.each(['finished', 'replaced'])('offers reload for a %s deletion without erasing new data', async (outcome) => {
    const h = await deletionPage()
    vi.spyOn(h.db.modes, 'bulkPut').mockRejectedValueOnce(new Error('private'))
    await click($('[data-testid=delete-all]'))
    await vi.waitFor(() => expect(document.body.textContent).toContain('設定とキーは削除しました'))
    const previous = await h.db.deletion.get('all')
    if (!previous) throw new Error('missing pending row')
    // Another instance finished and the user began using the app again.
    await finishDeletion(h.kv, h.db, previous.id)
    const saved = JSON.stringify(configured({ appearance: 'dark' }))
    await h.kv.set(SETTINGS_STORAGE_KEY, saved)
    await createSession(h.db, {
      id: 'new',
      modeId: 'conversation',
      modeName: '会話',
      startedAt: 3,
      endedAt: null,
      lastActiveAt: 3,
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
    if (outcome === 'replaced') await h.db.deletion.add({ scope: 'all', id: '1-2-3-4' })
    const write = vi.spyOn(h.kv, 'set')
    await click(byText('再試行', 'ion-button', document))
    await vi.waitFor(() => expect(document.body.textContent).toContain('削除の状態が変わりました'))
    expect(byText('再読み込み', 'ion-button', document)).toBeTruthy()
    expect(document.body.textContent).not.toMatch(/再試行|空き容量/)
    expect(document.querySelector('ion-tabs')).toBeNull()
    expect(write).not.toHaveBeenCalled()
    expect(h.kv.data[SETTINGS_STORAGE_KEY]).toBe(saved)
    expect(await h.db.sessions.get('new')).toBeTruthy()
    expect((await h.db.deletion.get('all'))?.id).toBe(outcome === 'replaced' ? '1-2-3-4' : undefined)
    await expect(h.controller.startSession({ modeId: 'conversation', mic: 'phone' })).rejects.toThrow(REFUSAL.deleting)
  })

  it('a deletion retry with a failed request read stays locked and offers another retry', async () => {
    const h = await deletionPage()
    const write = vi.spyOn(h.kv, 'set').mockResolvedValueOnce(false)
    await click($('[data-testid=delete-all]'))
    await vi.waitFor(() => expect(document.body.textContent).toContain('設定とキーの削除を確認できません'))
    vi.spyOn(h.db.deletion, 'get').mockRejectedValueOnce(new Error('private'))
    await click(byText('再試行', 'ion-button', document))
    await vi.waitFor(() => expect(document.body.textContent).toContain('削除の準備ができませんでした'))
    expect(document.body.textContent).not.toMatch(/再読み込み|private/)
    expect(write).toHaveBeenCalledTimes(1)
    expect(await h.db.usage.count()).toBe(1)
    await expect(h.store.update(() => configured())).rejects.toThrow()
    await click(byText('再試行', 'ion-button', document))
    await vi.waitFor(() => expect(document.querySelector('[data-testid=ob-close]')).toBeTruthy())
    expect(await h.db.usage.count()).toBe(0)
  })

  it('includes an End save in the reasons to wait when deletion cannot start', async () => {
    const h = await deletionPage()
    const release = h.controller.holdStarts()
    try {
      await click($('[data-testid=delete-all]'))
      expect(h.overlays.toasts.at(-1)?.message).toContain('会話の保存')
      expect(h.overlays.toasts.at(-1)?.message).toContain('履歴への質問')
      expect(await h.db.deletion.count()).toBe(0)
    } finally {
      release?.()
    }
  })

  it('explains a wait behind an unfinished save before clearing anything', async () => {
    const h = await deletionPage()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const set = h.kv.set.bind(h.kv)
    vi.spyOn(h.kv, 'set').mockImplementationOnce(async (key, value) => {
      await gate
      return set(key, value)
    })
    const saving = h.store.update((s) => ({ ...s, appearance: 'dark' }))
    try {
      await click($('[data-testid=delete-all]'))
      expect(document.body.textContent).toContain('削除はまだ始まっていません')
      expect(await h.db.deletion.count()).toBe(0)
      expect(await h.db.usage.count()).toBe(1)
    } finally {
      release()
      await saving
      await vi.waitFor(() => expect(document.querySelector('[data-testid=ob-close]')).toBeTruthy())
    }
    expect(await h.db.usage.count()).toBe(0)
  })

  it('a delayed clear blocks duplicate resets, old writes and starts, then releases once', async () => {
    const h = await deletionPage()
    const button = $('[data-testid=delete-all]')
    expect(top().textContent).toContain('再接続まで前の表示が残る')
    const app = h.root.querySelector('ion-app')
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const set = h.kv.set.bind(h.kv)
    const writes = vi.spyOn(h.kv, 'set').mockImplementationOnce(async (key, value) => {
      await gate
      return set(key, value)
    })
    button.click()
    button.click()
    await settle()
    expect(h.overlays.confirms).toHaveLength(1)
    expect(h.root.querySelector('ion-app') === app).toBe(true)
    expect(document.body.textContent).toContain('データを削除しています')
    expect(document.querySelector('ion-tabs')).toBeNull()
    await expect(h.store.saveMode(newCustomMode('during', 10))).rejects.toThrow()
    await expect(h.store.update((s) => s)).rejects.toThrow()
    await expect(h.controller.startSession({ modeId: 'conversation', mic: 'phone' })).rejects.toThrow(REFUSAL.deleting)
    release()
    await vi.waitFor(() => expect(document.querySelector('[data-testid=ob-close]')).toBeTruthy())
    expect(writes).toHaveBeenCalledOnce()
    expect(h.overlays.toasts.at(-1)?.message).toBe('スマホ内のデータを削除しました')
    expect(h.root.querySelector('ion-app') === app).toBe(true)
    expect(document.querySelectorAll('[data-testid=ob-close]')).toHaveLength(1)
    const unlock = h.controller.holdStarts()
    expect(unlock).toBeTypeOf('function')
    unlock?.()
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
    await vi.waitFor(() => expect($('[data-testid="detail-transcript"]').textContent).toContain('消えるべき発言'))
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-data"]'))
    await click($('[data-testid="delete-all"]'))
    const close = await vi.waitFor(() => $('[data-testid=ob-close]'))
    await click(close)
    await vi.waitFor(() => $('[data-testid=home-start]'))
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

  it.each(['showSupport', 'showMinutes', 'transcriptStrip'])('rolls back a refused toggle for %s', async (field) => {
    const h = await harness()
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-display"]'))
    vi.spyOn(h.kv, 'set').mockRejectedValueOnce(new Error('write'))
    const toggle = $(`[data-field="${field}"]`) as HTMLInputElement
    toggle.checked = false
    await ion(toggle, 'ionChange', { checked: false })
    expect(toggle.checked).toBe(true)
  })

  it.each([true, false])(
    'acknowledges a completed self-check with support disabled and minutes=%s',
    async (showMinutes) => {
      const h = await harness(configured({ display: { ...configured().display, showSupport: false, showMinutes } }))
      h.env.nav.selectTab('settings')
      await settle()
      await click($('[data-testid="nav-selfcheck"]'))
      await h.controller.runSelfCheck()
      await settle()
      expect(top().textContent).toContain('音声認識までの確認が終わりました')
      expect(top().textContent?.includes('「要約」→「接続テスト」')).toBe(showMinutes)
    },
  )

  it('グラス表示 toggles save immediately', async () => {
    const h = await harness()
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-display"]'))
    await ion($('[data-field="hideOwnWords"]'), 'ionChange', { checked: true })
    await ion($('[data-testid="caption-width"]'), 'ionChange', { value: 'narrow' })
    await ion($('[data-field="clearAfterQuietSec"]'), 'ionChange', { value: 5 })
    for (const field of ['showSupport', 'showMinutes', 'transcriptStrip']) {
      await ion($(`[data-field="${field}"]`), 'ionChange', { checked: false })
    }
    const d = h.store.get().settings.display
    expect(d).toMatchObject({ showSupport: false, showMinutes: false, transcriptStrip: false })
    expect(d).toMatchObject({ hideOwnWords: true, captionWidth: 'narrow', clearAfterQuietSec: 5, cueWidth: 'wide' })
  })

  it('動作チェック: no speech prompt or retry while a failed probe shuts down', async () => {
    const h = await harness(configured())
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-selfcheck"]'))
    h.controller.setState({
      selfCheck: {
        phrase: 'テストです',
        done: false,
        stages: [{ id: 'mic', state: 'stopping', message: 'マイクを停止しています', fix: '' }],
      },
    })
    await settle()
    expect($('[data-stage=mic] ion-spinner')).toBeTruthy()
    expect(top().textContent).toContain('マイクを停止しています')
    expect(top().textContent).not.toContain('テストです')
    expect(top().querySelector('[data-testid=run-self-check]')).toBeNull()
    expect(top().textContent).not.toContain('中止')
  })

  it('identifies two problems with one AI address on Home and in the probe', async () => {
    const s = configured()
    const h = await harness({
      ...s,
      llmProviders: s.llmProviders.map((r) => ({
        ...r,
        endpoint: { ...r.endpoint, baseUrl: 'wss://example.invalid' },
      })),
    })
    const check = () => {
      expect(top().textContent).toContain('会話サポート用AI　この接続先はアプリに登録されていません')
      expect(top().textContent).toContain('会話サポート用AI　https://')
    }
    check()
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-selfcheck"]'))
    await h.controller.runSelfCheck()
    await settle()
    check()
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
    await takeDailyCall(h.db, Date.now, () => 9, undefined, { endSessionId: 's2', receipt: {} })
    await vi.waitFor(() =>
      expect($('[data-testid="session-cost"]').textContent).toContain('不明1件・会話中3回・終了後1回'),
    )
    await ion($('ion-segment'), 'ionChange', { value: 'cues' })
    const cues = $('[data-testid="detail-cues"]').textContent ?? ''
    expect(cues).toContain('［回答］')
    expect(cues).toContain('12%です')
    expect(cues).toContain('控えめ')
  })
})

describe('settings writes and data deletion races (PR #9 final review)', () => {
  it('two auto-saves before the first write lands keep both changes', async () => {
    const kv = memStore({ [SETTINGS_STORAGE_KEY]: JSON.stringify(configured()) })
    const store = await AppStore.open(kv, new AppDB(`race-${Date.now()}`))
    const gates: (() => void)[] = []
    const set = kv.set
    kv.set = (k, v) => new Promise((r) => gates.push(() => void set(k, v).then(r)))
    const a = store.update((s) => ({ ...s, display: { ...s.display, cueWidth: 'narrow' } }))
    const b = store.update((s) => ({ ...s, display: { ...s.display, quietCues: true } }))
    await settle()
    expect(gates).toHaveLength(1) // the second write waits for the first
    gates.shift()?.()
    await settle()
    gates.shift()?.()
    await Promise.all([a, b])
    expect(store.get().settings.display).toMatchObject({ cueWidth: 'narrow', quietCues: true })
    expect(JSON.parse(kv.data[SETTINGS_STORAGE_KEY] ?? '{}').display).toMatchObject({
      cueWidth: 'narrow',
      quietCues: true,
    })
  })

  it('a refused update does not block later ones', async () => {
    const kv = memStore({ [SETTINGS_STORAGE_KEY]: JSON.stringify(configured()) })
    const store = await AppStore.open(kv, new AppDB(`race2-${Date.now()}`))
    const bad = store.update(() => {
      throw new Error('no')
    })
    const ok = store.update((s) => ({ ...s, appearance: 'dark' }))
    await expect(bad).rejects.toThrow('no')
    await ok
    expect(store.get().settings.appearance).toBe('dark')
  })

  it('a session started while the deletion confirm is open is not erased; starts wait until deletion ends', async () => {
    const h = await harness()
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-data"]'))
    const confirm = h.overlays.confirm
    h.overlays.confirm = async (o) => {
      await h.controller.startSession({ modeId: 'conversation', mic: 'glasses' })
      return confirm(o)
    }
    await click($('[data-testid="delete-all"]'))
    expect(h.controller.getState().live).not.toBeNull()
    expect(h.overlays.toasts.at(-1)).toEqual({ message: 'セッションを終了してから削除してください', tone: 'danger' })
    expect(h.kv.data[SETTINGS_STORAGE_KEY]).toContain(FAKE_LLM_KEY)
  })

  it('no start can begin while the deletion runs', async () => {
    const h = await harness()
    const release = h.controller.holdStarts()
    expect(release).not.toBeNull()
    await expect(h.controller.startSession({ modeId: 'conversation', mic: 'phone' })).rejects.toThrow(REFUSAL.deleting)
    release?.()
    release?.()
    await h.controller.startSession({ modeId: 'conversation', mic: 'phone' })
    expect(h.controller.holdStarts()).toBeNull()
  })
})

it('saves, validates and removes per-model rates without storing a key in them', async () => {
  const h = await harness()
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-caps"]'))
  await click($('[data-testid="nav-prices"]'))
  const save = () => $('[data-testid="save-price"]')
  await input($('[data-field="price-input"]'), '-1')
  expect(disabled(save())).toBe(true)
  await input($('[data-field="price-output"]'), '1')
  await input($('[data-field="price-input"]'), '0')
  expect(disabled(save())).toBe(true)
  await input($('[data-field="price-input"]'), '2.5')
  await input($('[data-field="price-output"]'), '10')
  await input($('[data-field="price-cached"]'), '')
  await click(save())
  expect(h.store.get().settings.rates).toMatchObject([{ input: 2.5, output: 10, cached: null }])
  expect(JSON.stringify(h.store.get().settings.rates)).not.toContain(FAKE_LLM_KEY)
  await click($('[data-testid="reset-price"]'))
  expect(h.store.get().settings.rates).toEqual([])
})
it('distinguishes same-label models and reopens small decimal prices for editing', async () => {
  const s = configured()
  const r = activeLlm(s)!
  const h = await harness({
    ...s,
    llmProviders: [r, { ...r, id: 'second' }],
    rates: [{ recordId: r.id, model: r.model, baseUrl: r.endpoint.baseUrl, input: 0.0000001, output: 1, cached: null }],
  })
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-caps"]'))
  await click($('[data-testid="nav-prices"]'))
  expect.soft(top().textContent).toContain('接続先1')
  expect.soft(top().textContent).toContain('接続先2')
  expect(disabled($('[data-testid="save-price"]'))).toBe(false)
})

it('confirms retention, keeps conversations during grace and cancels scheduled removal', async () => {
  const h = await harness()
  await createSession(h.db, {
    id: 'old',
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
  await appendSegments(h.db, [{ sessionId: 'old', at: 2, text: '確認', speaker: 'self' }], 2)
  await h.db.sessions.update('old', { endedAt: 3 })
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid=nav-retention]'))
  await vi.waitFor(() => expect($('[data-period="0"]').textContent).toContain('設定中'))
  h.overlays.confirmAnswers.push(false, true)
  await click($('[data-period="30"]'))
  await vi.waitFor(() => expect(h.overlays.confirmMessages.at(-1)).toContain('1件'))
  expect(h.overlays.confirmMessages.at(-1)).toContain('音声')
  expect(await h.db.retention.count()).toBe(0)
  await click($('[data-period="30"]'))
  await vi.waitFor(() => expect(top().textContent).toContain('削除予定　1件'))
  expect(h.overlays.toasts.map((t) => t.message).filter((m) => /7日後|保存期間を設定/.test(m))).toHaveLength(1)
  expect(await h.db.sessions.get('old')).toBeDefined()
  await click($('[data-period="0"]'))
  await vi.waitFor(() => expect(top().textContent).toContain('削除予定　0件'))
  expect(await h.db.retention.get('local')).toBeUndefined()
})
it('refreshes retention on returning to the foreground and reports a storage failure without details', async () => {
  const h = await harness()
  await settle()
  const get = vi.spyOn(h.db.retention, 'get').mockRejectedValueOnce(new Error('secret detail'))
  window.dispatchEvent(new Event('pageshow'))
  await vi.waitFor(() => expect(h.overlays.toasts.at(-1)?.message).toContain('保存期間を確認できません'))
  expect(h.overlays.toasts.at(-1)?.message).not.toContain('secret')
  get.mockClear()
  document.dispatchEvent(new Event('visibilitychange'))
  await vi.waitFor(() => expect(get).toHaveBeenCalledWith('local'))
  get.mockRestore()
})
it('lets the owner disable retention after a failed sweep without retrying it on page entry', async () => {
  const h = await harness()
  await settle()
  await h.db.retention.put({ id: 'local', days: 30, revision: crypto.randomUUID(), pending: [], checked: Date.now() })
  const write = vi.spyOn(h.db.retention, 'put').mockRejectedValue(new Error('disk'))
  window.dispatchEvent(new Event('pageshow'))
  await vi.waitFor(() => expect(h.overlays.toasts.at(-1)?.message).toContain('保存期間を確認できません'))
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid=nav-retention]'))
  await vi.waitFor(() => expect($('[data-period="30"]').textContent).toContain('設定中'))
  expect(write).toHaveBeenCalledTimes(1)
  await click($('[data-period="0"]'))
  await vi.waitFor(() => expect($('[data-period="0"]').textContent).toContain('設定中'))
  write.mockRestore()
})
it('allows cancellation of retention even if reading scheduled conversations fails', async () => {
  const h = await harness()
  await settle()
  await h.db.retention.put({ id: 'local', days: 30, revision: crypto.randomUUID(), pending: [], checked: Date.now() })
  h.env.nav.selectTab('settings')
  await settle()
  const read = vi.spyOn(h.db.sessions, 'where').mockImplementation(() => {
    throw new Error('disk')
  })
  try {
    await click($('[data-testid=nav-retention]'))
    await vi.waitFor(() => expect(top().textContent).toContain('削除予定を読み込めません'))
    await click($('[data-period="0"]'))
    await vi.waitFor(() => expect($('[data-period="0"]').textContent).toContain('設定中'))
  } finally {
    read.mockRestore()
  }
})

it('resets only an invalid retention policy and preserves a concurrent valid replacement', async () => {
  const h = await harness()
  await settle()
  const corrupt = { id: 'local' as const, days: 30 as const, revision: 'bad', checked: 1, pending: [] }
  await h.db.retention.put(corrupt)
  await h.db.folders.add({ id: 'keep', name: '仕事', key: '仕事' })
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid=nav-retention]'))
  await vi.waitFor(() => expect($('[data-testid=retention-reset]')).toBeTruthy())
  await click($('[data-testid=retention-reset]'))
  await vi.waitFor(() => expect($('[data-period="0"]').textContent).toContain('設定中'))
  expect(await h.db.retention.count()).toBe(0)
  expect(await h.db.folders.count()).toBe(1)
  await h.db.retention.put(corrupt)
  await vi.waitFor(() => expect($('[data-testid=retention-reset]')).toBeTruthy())
  const valid = { ...corrupt, revision: crypto.randomUUID() }
  await h.db.retention.put(valid)
  await click($('[data-testid=retention-reset]'))
  await vi.waitFor(() => expect($('[data-period="30"]').textContent).toContain('設定中'))
  expect(await h.db.retention.get('local')).toEqual(valid)
  expect(h.overlays.toasts.at(-1)?.message).toContain('設定は変更していません')
})

describe('プライベートモード', () => {
  it('remains private after an unconfirmed native opt-out until successful retry', async () => {
    const h = await harness(configured({ privateMode: true }))
    const set = h.kv.set.bind(h.kv)
    vi.spyOn(h.kv, 'set').mockImplementationOnce(async (k, v) => {
      await set(k, v)
      return false
    })
    await expect(h.store.update((s) => ({ ...s, privateMode: false }))).rejects.toThrow()
    expect((await loadSettings(h.kv)).privateMode).toBe(false)
    const b = await AppStore.open(h.kv, h.db)
    expect(b.get().settings.privateMode).toBe(true)
    await b.update((s) => ({ ...s, privateMode: false }))
    expect((await AppStore.open(h.kv, h.db)).get().settings.privateMode).toBe(false)
  })

  it('writes no opt-out without a durable marker, and full erase clears private mode', async () => {
    const h = await harness(configured({ privateMode: true }))
    vi.spyOn(h.db.deletion, 'put').mockRejectedValueOnce(new Error('full'))
    await expect(h.store.update((s) => ({ ...s, privateMode: false }))).rejects.toThrow()
    expect((await loadSettings(h.kv)).privateMode).toBe(true)
    await h.db.deletion.put({ scope: 'privacy', id: 'pending' })
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid=nav-data]'))
    await click($('[data-testid=delete-all]'))
    await vi.waitFor(() => $('[data-testid=ob-close]'))
    expect(h.overlays.confirmMessages.at(-1)).toContain('プライベートモードもオフ')
    expect((await AppStore.open(h.kv, h.db)).get().settings.privateMode).toBe(false)
  })

  it.each(['delete failure', 'replacement'])(
    'keeps private mode after verified native write and marker %s',
    async (reason) => {
      const h = await harness(configured({ privateMode: true }))
      const set = h.kv.set.bind(h.kv)
      let expected = ''
      vi.spyOn(h.kv, 'set').mockImplementationOnce(async (k, v) => {
        const ok = await set(k, v)
        if (reason === 'replacement') await h.db.deletion.put({ scope: 'privacy', id: 'other' })
        else vi.spyOn(h.db.deletion, 'delete').mockRejectedValueOnce(new Error('storage'))
        expected = (await h.db.deletion.get('privacy'))?.id ?? ''
        return ok
      })
      await expect(h.store.update((s) => ({ ...s, privateMode: false }))).rejects.toThrow()
      expect(expected).not.toBe('')
      expect((await h.db.deletion.get('privacy'))?.id).toBe(expected)
      expect((await loadSettings(h.kv)).privateMode).toBe(false)
      expect(h.store.get().settings.privateMode).toBe(true)
      expect((await AppStore.open(h.kv, h.db)).get().settings.privateMode).toBe(true)
    },
  )

  it('warns when the dashboard pending record cannot be stored', async () => {
    const h = await harness()
    const { dashboardStorage } = await import('../src/dashboard-storage')
    const kv = { get: async () => '', set: async () => true }
    Object.assign(h.kv, { dashboard: dashboardStorage(kv, kv, kv, undefined) })
    vi.spyOn(h.db.dashboard, 'put').mockRejectedValueOnce(Error('quota'))
    h.env.nav.selectTab('settings')
    await settle()
    await ion($('[data-field="privateMode"]'), 'ionChange', { checked: true })
    await vi.waitFor(() => expect(h.overlays.toasts.at(-1)?.message).toContain('カードを外し'))
    expect(h.store.get().settings.privateMode).toBe(false)
  })

  it('warns when the dashboard copy cannot be removed before privacy', async () => {
    const h = await harness()
    const { dashboardStorage } = await import('../src/dashboard-storage')
    const broken = {
      get: async () => {
        throw Error()
      },
      set: async () => false,
    }
    Object.assign(h.kv, { dashboard: dashboardStorage(broken, broken, broken, undefined) })
    h.env.nav.selectTab('settings')
    await settle()
    await ion($('[data-field="privateMode"]'), 'ionChange', { checked: true })
    await vi.waitFor(() => expect(h.overlays.toasts.at(-1)?.message).toContain('カードを外し'))
    expect(h.store.get().settings.privateMode).toBe(false)
  })

  it('identifies a pending mic selection when declining a privacy change', async () => {
    const h = await harness()
    h.env.nav.selectTab('settings')
    await settle()
    const save = h.env.store.saveMic('phone')
    await ion($('[data-field="privateMode"]'), 'ionChange', { checked: true })
    await save
    expect(h.overlays.toasts.at(-1)?.message).toBe(REFUSAL.micSaving)
    expect(h.store.get().settings.privateMode).toBe(false)
  })

  it('explains how to recover a microphone before changing privacy', async () => {
    const h = await harness()
    h.controller.setState({ micCloseError: true })
    h.env.nav.selectTab('settings')
    await settle()
    await ion($('[data-field="privateMode"]'), 'ionChange', { checked: true })
    expect(h.overlays.toasts.at(-1)?.message).toContain('ホームの「再試行」でマイクを閉じ直して')
  })

  it('shows the no-save notice before and during recording', async () => {
    const h = await harness(configured({ privateMode: true }))
    expect(top().textContent).toContain('プライベートモード')
    openStartSheet(h.env)
    await settle()
    expect(top().textContent).toContain('復元できません')
    await click($('[data-testid=start-go]'))
    expect(top().textContent).toContain('この会話は保存されません')
    await click($('[data-testid=end]'))
    expect(h.overlays.confirmMessages.at(-1)).toContain('この会話は保存されません')
  })

  it('keeps old installs off and recovers a corrupt privacy flag as on without losing credentials', async () => {
    const kv = memStore({ [SETTINGS_STORAGE_KEY]: '{}' })
    expect((await loadSettings(kv)).privateMode).toBe(false)
    await kv.set(SETTINGS_STORAGE_KEY, JSON.stringify({ ...configured(), privateMode: null }))
    const recovered = await loadSettings(kv)
    expect(recovered.privateMode).toBe(true)
    expect(activeLlm(recovered)?.endpoint.apiKey).toBe(FAKE_LLM_KEY)
    await kv.set(SETTINGS_STORAGE_KEY, JSON.stringify({ privateMode: true, debugLog: true }))
    expect(await loadSettings(kv)).toMatchObject({ privateMode: true, debugLog: false })
  })

  it('serializes changes, clears diagnostics and holds starts until durable', async () => {
    const h = await harness(configured({ debugLog: true }))
    h.env.nav.selectTab('settings')
    await settle()
    const clear = vi.spyOn(h.controller, 'clearLog')
    const set = h.kv.set.bind(h.kv)
    let release!: () => void
    vi.spyOn(h.kv, 'set').mockImplementationOnce(async (k, v) => {
      await new Promise<void>((r) => {
        release = r
      })
      return set(k, v)
    })
    const toggle = $('[data-field="privateMode"]')
    await ion(toggle, 'ionChange', { checked: true })
    expect(h.store.get().settings.privateMode).toBe(false)
    expect(disabled(toggle)).toBe(true)
    const other = h.env.store.update((s) => ({ ...s, appearance: 'dark' }))
    await expect(h.controller.startSession({ modeId: 'conversation', mic: 'phone' })).rejects.toThrow(
      REFUSAL.privacySaving,
    )
    release()
    await other
    await settle()
    expect(clear).toHaveBeenCalledOnce()
    expect(await loadSettings(h.kv)).toMatchObject({ privateMode: true, debugLog: false, appearance: 'dark' })
    await h.controller.startSession({ modeId: 'conversation', mic: 'phone' })
    expect(h.controller.getState().live?.persisted).toBe(false)
    await ion(toggle, 'ionChange', { checked: false })
    expect(h.store.get().settings.privateMode).toBe(true)
    await h.controller.end()
    await click($('[data-testid="nav-debug"]'))
    expect(disabled($('[data-field="debugLog"]'))).toBe(true)
    await ion($('[data-field="debugLog"]'), 'ionChange', { checked: true })
    expect(h.store.get().settings.debugLog).toBe(false)
  })

  it.each([true, false])('rolls back a failed change from %s and allows retry', async (privateMode) => {
    const h = await harness(configured({ privateMode }))
    h.env.nav.selectTab('settings')
    await settle()
    vi.spyOn(h.kv, 'set').mockResolvedValueOnce(false)
    const toggle = $('[data-field="privateMode"]') as HTMLIonToggleElement
    toggle.checked = !privateMode
    await ion(toggle, 'ionChange', { checked: !privateMode })
    expect(toggle.checked).toBe(privateMode)
    expect(h.overlays.toasts.at(-1)?.message).toContain(privateMode ? 'オンのまま' : 'オフのまま')
    expect((await loadSettings(h.kv)).privateMode).toBe(privateMode)
    await ion(toggle, 'ionChange', { checked: !privateMode })
    expect(await loadSettings(h.kv)).toMatchObject({ privateMode: !privateMode, debugLog: false })
  })
})

const placeToggle = () => $('[data-testid=place-switch]') as HTMLIonToggleElement
const placeEnabled = () => placeToggle().checked ?? placeToggle().hasAttribute('checked')
it('requires explicit consent, preserves places on opt-out and confirms removal', async () => {
  const h = await harness()
  h.env.nav.selectTab('settings')
  await vi.waitFor(() => expect(placeEnabled()).toBe(false))
  const toggle = () => ion(placeToggle(), 'ionChange', { checked: !placeEnabled() })
  h.overlays.confirmAnswers.push(false)
  await toggle()
  expect(h.overlays.confirmMessages.at(-1)).toContain('マイクが初めて使えるようになったとき')
  expect(top().textContent).toContain('再試行')
  expect(await h.db.placeConsent.count()).toBe(0)
  await toggle()
  await vi.waitFor(() => expect(placeEnabled()).toBe(true))
  await h.db.places.add({ sessionId: 's', version: 'v', kind: 'label', label: '合成テスト' })
  await toggle()
  await vi.waitFor(() => expect(placeEnabled()).toBe(false))
  expect(await h.db.places.count()).toBe(1)
  h.overlays.confirmAnswers.push(false)
  await click($('[data-testid=clear-places]'))
  expect(await h.db.places.count()).toBe(1)
  await click($('[data-testid=clear-places]'))
  await vi.waitFor(async () => expect(await h.db.places.count()).toBe(0))
  expect(await h.db.placeConsent.count()).toBe(0)
})
it('explains a place storage failure on the phone', async () => {
  const h = await harness()
  h.db.placeErrors.dispatchEvent(new Event('consent'))
  expect(h.overlays.toasts.at(-1)?.message).toContain('位置情報を取得しません')
  h.db.placeErrors.dispatchEvent(new Event('error'))
  expect(h.overlays.toasts.at(-1)?.message).toContain('場所を記録できませんでした')
})
it('allows clearing during the first fix, and stopping even if place counts fail', async () => {
  const h = await harness()
  await h.db.placeConsent.add({ id: 'location', generation: crypto.randomUUID() })
  h.env.nav.selectTab('settings')
  await vi.waitFor(() => expect(placeEnabled()).toBe(true))
  expect(disabled($('[data-testid=clear-places]'))).toBe(false)
  const mock = vi.spyOn(h.db.places, 'count').mockRejectedValue(new Error('failed'))
  await h.db.places.add({ sessionId: 's', version: 'v', kind: 'unavailable' })
  await settle()
  await ion(placeToggle(), 'ionChange', { checked: false })
  await vi.waitFor(async () => expect(await h.db.placeConsent.count()).toBe(0))
  mock.mockRestore()
})
it('can revoke consent while its current state cannot be read', async () => {
  const h = await harness()
  await h.db.placeConsent.add({ id: 'location', generation: crypto.randomUUID() })
  const failedRead = vi.spyOn(h.db.placeConsent, 'get').mockRejectedValue(new Error('unavailable'))
  await h.db.placeConsent.put({ id: 'location', generation: crypto.randomUUID() })
  h.env.nav.selectTab('settings')
  await vi.waitFor(() => expect(top().textContent).toContain('状態不明'))
  failedRead.mockRestore()
  await click($('[data-testid=place-stop]'))
  await vi.waitFor(async () => expect(await h.db.placeConsent.count()).toBe(0))
  await vi.waitFor(() => expect(placeEnabled()).toBe(false))
})
it('confirms stopping and clearing together without reading broken consent', async () => {
  const h = await harness()
  await h.db.places.add({ sessionId: 's', version: 'v', kind: 'label', label: '試験' })
  const failedRead = vi.spyOn(h.db.placeConsent, 'get').mockRejectedValue(new Error('unavailable'))
  await h.db.placeConsent.put({ id: 'location', generation: crypto.randomUUID() })
  h.env.nav.selectTab('settings')
  await vi.waitFor(() => expect(top().textContent).toContain('状態不明'))
  h.overlays.confirmAnswers.push(false)
  await click($('[data-testid=clear-places]'))
  expect(await h.db.places.count()).toBe(1)
  expect(await h.db.placeConsent.count()).toBe(1)
  await click($('[data-testid=clear-places]'))
  await vi.waitFor(async () => expect(await h.db.places.count()).toBe(0))
  expect(await h.db.placeConsent.count()).toBe(0)
  expect(h.overlays.confirmMessages.at(-1)).toContain('自動記録をオフ')
  failedRead.mockRestore()
})

it('saves the recorder default and rolls back a failed change', async () => {
  const h = await harness()
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid=nav-display]'))
  const toggle = $('[data-field=lensOff]') as HTMLInputElement
  await ion(toggle, 'ionChange', { checked: true })
  expect(h.store.get().settings.lensOff).toBe(true)
  vi.spyOn(h.kv, 'set').mockRejectedValueOnce(new Error('write'))
  toggle.checked = false
  await ion(toggle, 'ionChange', { checked: false })
  expect(toggle.checked).toBe(true)
  expect(h.store.get().settings.lensOff).toBe(true)
})
it('configures idle tools and rolls back a failed hub option', async () => {
  const h = await harness()
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid=nav-display]'))
  await click($('[data-testid=hub-link]'))
  await ion($('[data-testid=hub-style]'), 'ionChange', { value: 'cards' })
  expect(h.store.get().settings.hub.style).toBe('cards')
  expect(h.store.get().settings.hub.briefs).toBe(false)
  await ion($('[data-testid=hub-briefs]'), 'ionChange', { checked: true })
  expect(h.store.get().settings.hub.briefs).toBe(true)
  await click($('[data-testid=hub-up-captions]'))
  expect(h.store.get().settings.hub.tools[0]).toBe('captions')
  await ion($('[data-testid=hub-tool-tasks]'), 'ionChange', { checked: false })
  expect(h.store.get().settings.hub.tools).not.toContain('tasks')
  vi.spyOn(h.kv, 'set').mockRejectedValueOnce(new Error('write'))
  await ion($('[data-testid=hub-blank]'), 'ionChange', { checked: true })
  expect(h.store.get().settings.hub.blank).toBe(false)
})
it('explains the shared cost and rolls back a rejected translation preference', async () => {
  const h = await harness()
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid=nav-display]'))
  const el = $('[data-field=liveLanguage]') as HTMLIonSelectElement
  expect(h.store.get().settings.display.liveLanguage).toBe('off')
  expect(document.body.textContent).toContain('現在の言語は「日本語」')
  expect(document.body.textContent).toContain('会話と1日のAI利用回数')
  await ion(el, 'ionChange', { value: 'en' })
  expect(h.store.get().settings.display.liveLanguage).toBe('en')
  vi.spyOn(h.kv, 'set').mockRejectedValueOnce(new Error('write'))
  await ion(el, 'ionChange', { value: 'all' })
  expect(el.value).toBe('en')
  expect(h.store.get().settings.display.liveLanguage).toBe('en')
})

it('searches on request only and requires separate consent to show weather', async () => {
  const h = await harness()
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid=nav-display]'))
  await click($('[data-testid=hub-link]'))
  await click($('[data-testid=weather-link]'))
  expect(top().textContent).toContain('現在の待機画面では天気が表示されません')
  const send = vi
    .fn()
    .mockResolvedValue(
      Response.json({ generationtime_ms: 1, results: [{ name: '試験市', latitude: 35.664, longitude: 139.827 }] }),
    )
  vi.stubGlobal('fetch', send)
  try {
    await input($('[data-testid=weather-term]'), '試験市')
    expect(send).not.toHaveBeenCalled()
    await click($('[data-testid=weather-search]'))
    await vi.waitFor(() => expect(document.querySelector('[data-testid=weather-city]')).toBeTruthy())
    h.overlays.confirmAnswers.push(false)
    await click($('[data-testid=weather-city]'))
    expect(h.store.get().settings.weather).toBeNull()
    await click($('[data-testid=weather-city]'))
    expect(h.store.get().settings.weather).toMatchObject({ consent: true, latitude: 35.66, longitude: 139.83 })
    await ion($('[data-testid=weather-unit]'), 'ionChange', { checked: true })
    expect(h.store.get().settings.weather?.fahrenheit).toBe(true)
    await click($('[data-testid=weather-off]'))
    expect(h.store.get().settings.weather).toBeNull()
    expect(send).toHaveBeenCalledTimes(1)
  } finally {
    vi.unstubAllGlobals()
  }
})

it('opens weather credits once on a lens tap and cancels geocoding when hidden', async () => {
  const h = await harness()
  await h.store.update((s) => ({
    ...s,
    weather: { label: '試験市', consent: true, fahrenheit: false, latitude: 10, longitude: 15 },
  }))
  h.controller.setState({ weatherRequest: 1 })
  await settle()
  const page = top()
  expect(page.querySelector('a[href="https://open-meteo.com/"]')).toBeTruthy()
  h.controller.setState({ weatherRequest: 2 })
  await settle()
  expect(top()).toBe(page)
  const send = vi.fn().mockReturnValue(new Promise(() => {}))
  vi.stubGlobal('fetch', send)
  try {
    await input($('[data-testid=weather-term]'), '試験市')
    await click($('[data-testid=weather-search]'))
    const signal = send.mock.calls[0]?.[1].signal
    expect(signal.aborted).toBe(false)
    h.env.nav.selectTab('settings')
    await settle()
    expect(signal.aborted).toBe(true)
  } finally {
    vi.unstubAllGlobals()
  }
})

describe('§89 settings by sentence', () => {
  const open = async () => {
    const h = await harness()
    const create = vi.fn<NonNullable<typeof h.env.controller.generateSettings>>()
    h.env.controller.generateSettings = create
    h.env.nav.selectTab('settings')
    await settle()
    const before = h.store.get().settings
    const draft = settingsDraft(
      JSON.stringify({
        changes: [
          { field: 'cueHoldSec', value: '27' },
          { field: 'appearance', value: 'dark' },
        ],
      }),
      before,
    )
    create.mockResolvedValue({ message: '確認', draft })
    await input($('[data-testid=settings-text]'), 'ダークにしてヒントは27秒')
    const button = $('[data-testid=settings-propose]')
    return { h, create, before, button, draft }
  }
  it('saves all proposed changes only after review', async () => {
    const { h, button, before, create, draft } = await open()
    await click(button)
    expect(h.store.get().settings).toBe(before)
    expect(top().textContent).toContain('27秒')
    await click($('[data-testid=settings-apply]'))
    await vi.waitFor(() => expect(h.store.get().settings.display.cueHoldSec).toBe(27))
    expect(h.store.get().settings.appearance).toBe('dark')
    await settle()
    expect(top().textContent).toContain('設定を変更しました')
    expect(create).toHaveBeenCalledOnce()
  })
  it('discards late proposals after leaving and prevents duplicate calls', async () => {
    const { h, button, create, draft, before } = await open()
    let finish!: () => void
    create.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ message: '確認', draft })
        }),
    )
    button.click()
    button.click()
    await settle()
    expect(create).toHaveBeenCalledOnce()
    h.env.nav.selectTab('home')
    await settle()
    expect(create.mock.calls[0]?.[1].aborted).toBe(true)
    finish()
    await settle()
    h.env.nav.selectTab('settings')
    await settle()
    expect(top().querySelector('[data-testid=settings-apply]')).toBeNull()
    expect(h.store.get().settings).toBe(before)
  })
  it('discards a preview after a competing settings write', async () => {
    const { h, button, before } = await open()
    await click(button)
    expect($('[data-testid=settings-apply]')).toBeTruthy()
    await h.store.update((s) => ({ ...s, appearance: 'light' }))
    await settle()
    expect(top().querySelector('[data-testid=settings-apply]')).toBeNull()
    expect(h.store.get().settings.display.cueHoldSec).toBe(before.display.cueHoldSec)
  })
})

it('§89 points to dedicated controls for keys and privacy', async () => {
  const h = await harness()
  h.env.nav.selectTab('settings')
  await settle()
  await input($('[data-testid=settings-text]'), 'プライベートモードをオン')
  expect(top().textContent).toContain('この画面の「プライベートモード」')
  expect(top().textContent).toContain('キーは「接続」')
})
it('§98 moves a tool above the previous visible tool when Calendar is disconnected', async () => {
  const h = await harness()
  await h.store.update((s) => ({ ...s, hub: { ...s.hub, style: 'cards', tools: ['record', 'calendar', 'tasks'] } }))
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid=nav-display]'))
  await click($('[data-testid=hub-link]'))
  expect(document.querySelector('[data-testid=hub-tool-calendar]')).toBeNull()
  await click($('[data-testid=hub-up-tasks]'))
  expect(h.store.get().settings.hub.tools.filter((t) => t !== 'calendar')).toEqual(['tasks', 'record'])
})
it('§98 shows the record fallback when the only saved tool is disconnected', async () => {
  const h = await harness()
  await h.store.update((s) => ({ ...s, hub: { ...s.hub, style: 'text', tools: ['calendar'] } }))
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid=nav-display]'))
  await click($('[data-testid=hub-link]'))
  expect($('[data-testid=hub-tool-record]').hasAttribute('checked')).toBe(true)
})
it.each(['present', 'type', 'terminal'] as const)(
  '§106 §118 keeps explicit hub order until adding and moving %s',
  async (tool) => {
    const h = await harness()
    const original = ['record', 'calendar', 'tasks'] as const
    await h.store.update((s) => ({ ...s, hub: { ...s.hub, style: 'cards', tools: [...original] } }))
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid=nav-display]'))
    await click($('[data-testid=hub-link]'))
    if (tool === 'terminal') {
      expect(top().textContent).toContain('周囲の声も音声認識サービスに送ります')
      expect(top().textContent).toContain('常に端末内で音声認識')
      expect(top().textContent).toContain('無音でも最長5分')
      expect(top().textContent).toContain('2000文字を超えると送信できません')
    }
    const get = () => h.store.get().settings.hub.tools
    expect(get()).toEqual(original)
    await ion($(`[data-testid=hub-tool-${tool}]`), 'ionChange', { checked: true })
    expect(get()).toEqual([...original, tool])
    await click($(`[data-testid=hub-up-${tool}]`))
    expect(get()).toEqual(['record', 'calendar', tool, 'tasks'])
    await click($(`[data-testid=hub-up-${tool}]`))
    expect(get().filter((t) => t !== 'calendar')).toEqual([tool, 'record', 'tasks'])
    await ion($(`[data-testid=hub-tool-${tool}]`), 'ionChange', { checked: false })
    expect(get()).toEqual(original)
  },
)

it('§118 places silent Ask immediately before voice Ask by default', async () => {
  const h = await harness()
  const tools = h.store.get().settings.hub.tools
  expect(tools).toContain('type')
  expect(tools[tools.indexOf('type') + 1]).toBe('ask')
})

describe('§120 agent settings', () => {
  async function open(demo = false) {
    const h = await harness()
    if (demo) vi.spyOn(h.controller, 'demo', 'get').mockReturnValue(true)
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid=nav-agents]'))
    return h
  }
  it('does not offer credential entry or testing in demo mode', async () => {
    await open(true)
    expect(top().textContent).toContain('デモでは')
    expect(top().querySelector('ion-input')).toBeNull()
    expect(top().textContent).not.toContain('接続を確認')
  })
  it.each(['cancel', 'accept', 'disable', 'leave'] as const)('§134 explicit agent memory consent %s', async (mode) => {
    const h = await open()
    const site = 'https://private.invalid'
    const before = AGENT_ORIGINS.hermes
    vi.stubGlobal('origin', 'https://app.invalid')
    try {
      AGENT_ORIGINS.hermes = new Set([site])
      const row = {
        id: crypto.randomUUID(),
        kind: 'hermes' as const,
        label: '確認用',
        model: '',
        endpoint: { baseUrl: site + '/v1', keyOrigin: site, apiKey: 'synthetic-first' },
      }
      await h.store.update((s) => ({ ...s, agents: [row], defaultAgentId: row.id }))
      await settle()
      expect(h.store.memoryDestination()).toBeUndefined()
      const confirm = vi.spyOn(h.overlays, 'confirm').mockImplementationOnce(async () => {
        if (mode === 'leave') h.env.nav.selectTab('home')
        return mode !== 'cancel'
      })
      await click($('[data-testid=memory-consent]'))
      expect(confirm.mock.calls[0]?.[0].message).toContain(site)
      expect(confirm.mock.calls[0]?.[0].message).not.toContain('synthetic-first')
      if (mode === 'cancel' || mode === 'leave') {
        expect(h.store.memoryDestination()).toBeUndefined()
        return
      }
      await vi.waitFor(() => expect(h.store.memoryDestination()).toBeTruthy())
      if (mode === 'disable') {
        await click($('[data-testid=memory-consent]'))
        await vi.waitFor(() => expect(h.store.memoryDestination()).toBeUndefined())
        expect(await h.db.memoryGrants.count()).toBe(0)
      }
    } finally {
      AGENT_ORIGINS.hermes = before
      vi.unstubAllGlobals()
    }
  })
  it('§124 separates local device creation from pairing and removes the secret on editing', async () => {
    const h = await open()
    const site = 'https://private.invalid'
    const before = AGENT_ORIGINS.openclaw
    const socket = vi.fn()
    vi.stubGlobal('WebSocket', socket)
    vi.stubGlobal('origin', 'https://app.invalid')
    try {
      AGENT_ORIGINS.openclaw = new Set([site])
      const row = {
        id: crypto.randomUUID(),
        kind: 'openclaw' as const,
        label: '試験',
        model: 'main',
        endpoint: { baseUrl: site + '/v1', apiKey: 'synthetic-first', keyOrigin: site },
      }
      await h.store.update((s) => ({ ...s, agents: [row] }))
      await settle()
      h.overlays.confirmAnswers.push(false)
      await click(byText('機器の鍵を作成', 'ion-item'))
      expect(h.store.get().settings.agents[0]?.device).toBeUndefined()
      h.overlays.confirmAnswers.push(true)
      await click(byText('機器の鍵を作成', 'ion-item'))
      await vi.waitFor(() => expect(h.store.get().settings.agents[0]?.device).toBeDefined())
      const device = h.store.get().settings.agents[0]!.device!
      expect(top().textContent).toContain(device.fingerprint)
      expect(top().textContent).not.toContain(device.d)
      h.overlays.confirmAnswers.push(false)
      await click(byText('機器の接続を確認', 'ion-item'))
      expect(socket).not.toHaveBeenCalled()
      await click($('ion-item[detail]'))
      await input($('ion-input[label="表示名"]'), '変更')
      await click(byText('保存', 'ion-button'))
      expect(h.store.get().settings.agents[0]?.device).toBeUndefined()
    } finally {
      AGENT_ORIGINS.openclaw = before
      vi.unstubAllGlobals()
    }
  })
  it('does not silently clear a protected OpenClaw ID on rename', async () => {
    const h = await open()
    const site = 'https://private.invalid'
    const before = AGENT_ORIGINS.openclaw
    vi.stubGlobal('origin', 'https://app.invalid')
    try {
      AGENT_ORIGINS.openclaw = new Set([site])
      const row = {
        id: crypto.randomUUID(),
        kind: 'openclaw' as const,
        label: '試験',
        model: 'team-local',
        endpoint: { baseUrl: site + '/v1', apiKey: 'synthetic-first', keyOrigin: site },
      }
      await h.store.update((s) => ({
        ...s,
        agents: [
          row,
          { ...row, id: crypto.randomUUID(), label: '別', model: '', endpoint: { ...row.endpoint, apiKey: 'local' } },
        ],
      }))
      await settle()
      await click($('ion-item[detail]'))
      await input($('ion-input[label="表示名"]'), '変更')
      await click(byText('保存', 'ion-button'))
      expect(h.store.get().settings.agents[0]?.model).toBe('team-local')
      expect(top().textContent).toContain('再入力')
      await click(byText('IDを解除', 'ion-button'))
      await click(byText('保存', 'ion-button'))
      expect(h.store.get().settings.agents[0]?.model).toBe('')
    } finally {
      AGENT_ORIGINS.openclaw = before
      vi.unstubAllGlobals()
    }
  })
  it('§135 explains missing Hermes commands locally only for Hermes', async () => {
    const h = await open()
    const before = h.store.get().settings
    await click(byText('接続を追加', 'ion-button'))
    const send = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error())
    try {
      const choose = (value: string) => ion($('ion-select[label="種類"]'), 'ionChange', { value })
      expect(top().textContent).not.toContain('ターミナルを開き直')
      await choose('hermes')
      expect(top().textContent).toContain('ターミナルを開き直')
      expect(top().textContent).toContain('PATH')
      await choose('openclaw')
      expect(top().textContent).not.toContain('ターミナルを開き直')
      await choose('hermes')
      expect(top().textContent).toContain('ターミナルを開き直')
      expect(h.store.get().settings).toBe(before)
      expect(send).not.toHaveBeenCalled()
    } finally {
      send.mockRestore()
    }
  })
  it.each(['種類', '接続先'])('localizes the %s dialog', async (label) => {
    await open()
    await click(byText('接続を追加', 'ion-button'))
    const select = $('ion-select[label="' + label + '"]')
    expect(select.getAttribute('cancelText')).toBe('キャンセル')
    expect(select.getAttribute('okText')).toBe('決定')
  })
  it('discards unsaved keys on endpoint switches and cancels outdated tests', async () => {
    const h = await open()
    await click(byText('接続を追加', 'ion-button'))
    await input($('ion-input[label="表示名"]'), '試験')
    await input($('ion-input[label="モデル名"]'), 'example')
    const choose = (value: string) => ion($('ion-select[label="接続先"]'), 'ionChange', { value })
    await choose('https://api.openai.com/v1')
    await input($('ion-input[type="password"]'), 'synthetic-first')
    await choose('https://api.groq.com/openai/v1')
    await click(byText('保存', 'ion-button'))
    expect(h.store.get().settings.agents).toHaveLength(0)
    await input($('ion-input[type="password"]'), 'synthetic-second')
    await click(byText('保存', 'ion-button'))
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(() => {}))
    try {
      const button = byText('接続を確認', 'ion-item')
      await click(button)
      await click(button)
      expect(send).toHaveBeenCalledOnce()
      const signal = send.mock.calls[0]?.[1]?.signal
      expect(signal?.aborted).toBe(false)
      await h.store.update((s) => ({ ...s, agents: [] }))
      await settle()
      expect(signal?.aborted).toBe(true)
      expect(top().textContent).not.toContain('取得できました')
    } finally {
      send.mockRestore()
    }
  })
  it('separates saving, selecting, testing and deleting a connection', async () => {
    const h = await open()
    const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: [{ id: 'test' }] }))
    try {
      await click(byText('接続を追加', 'ion-button'))
      await input($('ion-input[label="表示名"]'), '個人用')
      await ion($('ion-select[label="接続先"]'), 'ionChange', { value: 'https://api.openai.com/v1' })
      const longModel = 'a'.repeat(36)
      await input($('ion-input[label="モデル名"]'), longModel)
      await input($('ion-input[type="password"]'), 'synthetic-agent-key')
      await click(byText('保存', 'ion-button'))
      const row = h.store.get().settings.agents[0]!
      expect(row.label).toBe('個人用')
      expect(document.documentElement.outerHTML).not.toContain('synthetic-agent-key')
      await h.store.update((s) => ({ ...s, askAgentId: row.id }))
      await settle()
      await click($('ion-item[detail]'))
      await input($('ion-input[label="表示名"]'), '変更')
      await click(byText('保存', 'ion-button'))
      expect(h.store.get().settings.agents[0]?.model).toBe(longModel)
      expect(h.store.get().settings.askAgentId).toBeNull()
      await click(byText('既定にする', 'ion-item'))
      expect(h.store.get().settings.defaultAgentId).toBe(row.id)
      expect(send).not.toHaveBeenCalled()
      await click(byText('接続を確認', 'ion-item'))
      expect(send).toHaveBeenCalledOnce()
      expect(top().textContent).toContain('モデル一覧を取得')
      await h.store.update((s) => ({ ...s, askAgentId: row.id }))
      await settle()
      await click(byText('接続設定を削除', 'ion-label'))
      expect(h.store.get().settings.askAgentId).toBeNull()
      expect(h.store.get().settings.agents).toEqual([])
      expect(h.store.get().settings.defaultAgentId).toBeNull()
    } finally {
      send.mockRestore()
    }
  })
})
it('§145 suppresses an unsafe saved override in pricing', async () => {
  const settings = configured()
  settings.llmUse.summary.model = FAKE_STT_KEY
  const h = await harness(settings)
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-caps"]'))
  await click($('[data-testid="nav-prices"]'))
  expect(top().textContent?.includes(FAKE_STT_KEY)).toBe(false)
  expect(top().querySelectorAll('[data-testid=save-price]')).toHaveLength(1)
})
it('§145 blocks a saved AI key pasted into the speech model before probing or saving', async () => {
  const h = await harness(configured())
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-stt"]'))
  await click($('[data-record]'))
  await input($('[data-field="model"]'), FAKE_LLM_KEY)
  expect(disabled($('[data-testid="test-provider"]'))).toBe(true)
  expect(disabled($('[data-testid="save-provider"]'))).toBe(true)
})
