// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { describe, expect, it, vi } from 'vitest'
import { parseSettings, SETTINGS_STORAGE_KEY, type Settings } from '../src/config'
import { AppDB, takeDailyCall } from '../src/db'
import { testLlmConnection } from '../src/llm/check'
import { LlmError } from '../src/llm/client'
import { REFUSAL, STATUS_TEXT } from '../src/status'
import { STT_REASON } from '../src/stt/types'
import { TranslateController } from '../src/translate/controller'
import { mountApp } from '../src/ui/app'
import { FakeController } from '../src/ui/fake-controller'
import { AppStore } from '../src/ui/store'
import { FakeStt, fakeBridge, StubTransport } from './helpers/translate'
import {
  $,
  click,
  configured,
  disabled,
  FAKE_LLM_KEY,
  FAKE_STT_KEY,
  type FakeOverlays,
  fakeOverlays,
  input,
  ion,
  memStore,
  ownUseRecord,
  settle,
} from './helpers/ui'

/** Full app shell (SPEC §17.5): main FakeController + the real TranslateController behind the 翻訳 tab. */
let n = 0
async function translateHarness(
  settings: Settings = configured(),
  o: { bridge?: boolean; refuse?: string; holdPage?: boolean } = {},
) {
  document.body.innerHTML = ''
  const kv = memStore({ [SETTINGS_STORAGE_KEY]: JSON.stringify(settings) })
  const db = new AppDB(`uit-${n++}-${Date.now()}`)
  const store = await AppStore.open(kv, db)
  const fb = fakeBridge({ holdPage: o.holdPage ?? false })
  const stts: FakeStt[] = []
  const transport = new StubTransport()
  const controller = new FakeController({
    getSettings: () => store.get().settings,
    getModes: () => store.get().modes,
    db,
  })
  const translate = new TranslateController({
    bridge: o.bridge === false ? null : fb.bridge,
    getSettings: () => store.get().settings,
    subscribeSettings: (fn) => store.subscribe(fn),
    db,
    transport,
    textIntervalMs: 0,
    refuse: () => o.refuse ?? null,
    sttFactory: (record, emit, tuning) => {
      const s = new FakeStt(record, emit, tuning)
      stts.push(s)
      return s
    },
  })
  const root = document.createElement('div')
  document.body.append(root)
  let overlays: FakeOverlays | null = null
  const env = mountApp(root, {
    store,
    controller,
    translate,
    overlays: (getEnv) => {
      overlays = fakeOverlays(getEnv)
      return overlays
    },
    version: '9.9.9',
  })
  await settle()
  if (!overlays) throw new Error('overlays')
  env.nav.selectTab('translate')
  await settle()
  return { env, store, db, controller, translate, overlays: overlays as FakeOverlays, fb, stts, transport, kv }
}

describe('full app phone UI: 翻訳 tab', () => {
  it.each([401, 402, 403])(
    'explains a %i translation stop even while STT has a higher priority error',
    async (code) => {
      const h = await translateHarness()
      try {
        h.transport.reply = () => new LlmError(code === 402 ? 'badRequest' : 'auth', code)
        await click($('[data-testid=tr-toggle]'))
        h.stts.at(-1)?.final('Original sentence.', 'en')
        await vi.waitFor(() =>
          expect($('[data-testid=tr-blocked]').textContent).toContain(code === 402 ? '残高' : '利用権限'),
        )
        h.stts.at(-1)?.emit({ type: 'status', status: { kind: 'gaveUp', reason: STT_REASON.gaveUp } })
        await settle()
        expect($('[data-testid=tr-status]').textContent).toBe(STATUS_TEXT.sttGaveUp)
        expect($('[data-testid=tr-blocked]').textContent).toContain('翻訳を停止')
        expect($('[data-testid=tr-shown]').textContent).toContain('Original sentence.')
        await click($('[data-testid=tr-toggle]'))
        expect(document.querySelector('[data-testid=tr-blocked]')).toBeNull()
      } finally {
        await h.translate.dispose()
      }
    },
  )

  it.each([true, false])('holds translation start until the mic choice is saved (success: %s)', async (ok) => {
    const h = await translateHarness(configured({ mic: 'phone' }))
    let release = () => {}
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    const set = h.kv.set.bind(h.kv)
    const save = vi.spyOn(h.kv, 'set').mockImplementationOnce(async (key, value) => {
      await hold
      return ok && set(key, value)
    })
    try {
      const mic = $('[data-testid=mic-segment]')
      const start = $('[data-testid=tr-toggle]')
      await ion(mic, 'ionChange', { value: 'glasses' })
      expect(save).toHaveBeenCalledOnce()
      expect.soft(disabled(mic)).toBe(true)
      expect.soft(disabled(start)).toBe(true)
      await click(start)
      expect.soft(h.stts).toHaveLength(0)
      expect.soft(h.fb.audio).toEqual([])
      release()
      await settle()
      expect(disabled(start)).toBe(false)
      const expected = ok ? 'glasses' : 'phone'
      expect(h.translate.getTranslateState().mic).toBe(expected)
      expect(h.store.get().settings.mic).toBe(expected)
      expect(h.fb.audio).toEqual([])
      if (!ok) expect(h.overlays.toasts.at(-1)?.tone).toBe('danger')
      await click(start)
      expect(h.fb.audio).toEqual([{ open: true, source: expected }])
    } finally {
      release()
      await h.translate.dispose()
    }
  })

  it('blocks translation mic edits during startup and accepts a switch after capture begins', async () => {
    const h = await translateHarness(configured({ mic: 'glasses' }), { holdPage: true })
    try {
      await click($('[data-testid="tr-toggle"]'))
      const mic = $('[data-testid="mic-segment"]')
      const update = vi.spyOn(h.env.store, 'saveMic')
      expect(disabled(mic)).toBe(true)
      await ion(mic, 'ionChange', { value: 'phone' })
      await ion(mic, 'ionChange', { value: 'glasses' })
      expect(update).not.toHaveBeenCalled()
      h.fb.releasePage()
      await settle()
      expect(h.fb.audio).toEqual([{ open: true, source: 'glasses' }])
      expect(disabled(mic)).toBe(false)
      await ion(mic, 'ionChange', { value: 'phone' })
      expect(h.fb.audio.at(-1)).toMatchObject({ open: true, source: 'phone' })
    } finally {
      h.fb.releasePage()
      await h.translate.dispose()
    }
  })

  it('saves once across tabs and lets stop cancel a pending translation mic change', async () => {
    const h = await translateHarness(configured({ mic: 'phone' }))
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const set = h.kv.set.bind(h.kv)
    vi.spyOn(h.kv, 'set').mockImplementationOnce(async (key, value) => {
      await gate
      return set(key, value)
    })
    try {
      await click($('[data-testid=tr-toggle]'))
      await ion($('[data-testid=mic-segment]'), 'ionChange', { value: 'glasses' })
      await expect(h.env.store.saveMic('phone')).rejects.toThrow(REFUSAL.micSaving)
      expect(h.fb.audio).toEqual([{ open: true, source: 'phone' }])
      expect(disabled($('[data-testid=tr-toggle]'))).toBe(false)
      await click($('[data-testid=tr-toggle]'))
      h.env.nav.selectTab('home')
      await settle()
      expect(disabled($('[data-testid=home-start]'))).toBe(true)
      expect(disabled($('[data-testid=captions-shortcut]'))).toBe(true)
      release()
      await settle()
      expect(disabled($('[data-testid=home-start]'))).toBe(false)
      expect(h.store.get().settings.mic).toBe('glasses')
      expect(h.fb.audio.map((a) => a.open)).toEqual([true, false])
      expect(h.translate.active).toBe(false)
    } finally {
      release()
      await h.translate.dispose()
    }
  })

  it('a glasses override can switch to the saved source and does not persist into the next phone start', async () => {
    const h = await translateHarness(configured({ mic: 'phone' }))
    try {
      await h.translate.start('glasses')
      await settle()
      expect(h.translate.getTranslateState().mic).toBe('glasses')
      await ion($('[data-testid=mic-segment]'), 'ionChange', { value: 'phone' })
      expect(h.fb.audio.filter((a) => a.open).map((a) => a.source)).toEqual(['glasses', 'phone'])
      await h.translate.stop()
      await h.translate.start('glasses')
      await h.translate.stop()
      await settle()
      expect(h.translate.getTranslateState().mic).toBe('phone')
      await click($('[data-testid=tr-toggle]'))
      expect(h.fb.audio.at(-1)).toEqual({ open: true, source: 'phone' })
    } finally {
      await h.translate.dispose()
    }
  })

  it('T6: full §66 tabs; start works; pairs shown and never written to Dexie', async () => {
    const h = await translateHarness()
    const tabs = [...document.querySelectorAll('[data-tab-button]')].map((e) => e.getAttribute('data-tab-button'))
    expect(tabs).toEqual(['home', 'today', 'ask', 'memory', 'sessions', 'translate', 'settings'])
    expect(document.querySelector('[data-tab-button="translate"]')?.textContent).toContain('翻訳')
    const btn = $('[data-testid="tr-toggle"]')
    expect(btn.textContent).toContain('翻訳を開始')
    expect(disabled(btn)).toBe(false)
    await click(btn)
    await settle()
    expect(h.translate.getTranslateState().running).toBe(true)
    expect($('[data-testid="tr-toggle"]').textContent).toContain('翻訳を停止')
    h.stts.at(-1)?.final('Good morning everyone.', 'en')
    await settle(20)
    expect($('[data-testid="tr-pairs"]').textContent).toContain('Good morning everyone.')
    expect($('[data-testid="tr-shown"]').textContent).toContain('訳')
    await click($('[data-testid="tr-toggle"]'))
    await settle()
    expect(h.translate.getTranslateState().running).toBe(false)
    expect(await h.db.sessions.count()).toBe(0)
    expect(await h.db.segments.count()).toBe(0)
    expect(await h.db.cues.count()).toBe(0)
  })

  it('deletion drops stopped translations and the saved and unsaved provider form on 翻訳', async () => {
    const h = await translateHarness()
    await click($('[data-testid=tr-toggle]'))
    h.stts.at(-1)?.final('Private sample for the translation tab.', 'en')
    await settle(20)
    await click($('[data-testid=tr-toggle]'))
    expect(h.translate.getTranslateState().pairs).toHaveLength(1)
    await h.store.update((s) => ({ ...s, activeSttId: null }))
    await settle()
    await click($('[data-testid=tr-setup-llm]'))
    await click($('[data-record]'))
    await input($('[data-field=apiKey]'), 'mock draft')
    const form = $('[data-testid=save-provider]')
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid=nav-data]'))
    await click($('[data-testid=delete-all]'))
    const close = await vi.waitFor(() => $('[data-testid=ob-close]'))
    expect(form.isConnected).toBe(false)
    expect(h.translate.getTranslateState()).toMatchObject({ pairs: [], partial: '', pendingSource: '', running: false })
    expect(document.body.textContent).not.toContain('Private sample')
    await click(close)
    await vi.waitFor(() => $('[data-testid=home-start]'))
    h.env.nav.selectTab('translate')
    await settle()
    expect($('[data-testid=tr-toggle]')).toBeTruthy()
    expect(document.querySelector('[data-testid=tr-shown], [data-testid=provider-list]')).toBeNull()
    expect(h.translate.getTranslateState().todayCalls).toBe(0)
    await h.translate.dispose()
  })

  it('preserves the missing bridge warning when local translation state is erased', async () => {
    const h = await translateHarness(configured(), { bridge: false })
    expect(h.translate.getTranslateState().statusLine).toBe(STATUS_TEXT.noBridge)
    h.translate.clearPrivateData()
    expect(h.translate.getTranslateState().statusLine).toBe(STATUS_TEXT.noBridge)
    await h.translate.dispose()
  })

  it('keeps both open daily totals in sync with provider checks, translation and data deletion', async () => {
    const s = configured()
    const h = await translateHarness({ ...s, caps: { ...s.caps, dailyCalls: 2 } })
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-caps"]'))
    await settle()
    const total = (n: number) => {
      expect($('[data-testid="usage-today"]', document).textContent).toBe(`${n} / 2回`)
      expect(document.body.textContent).toContain(`今日のAI呼び出し ${n} / 2回`)
    }
    total(0)
    const res = await testLlmConnection(s.llmProviders[0]!, h.store.get().settings, {
      db: h.db,
      transport: h.transport,
    })
    expect(res.ok).toBe(true)
    await settle(20)
    total(1)
    h.env.nav.selectTab('translate')
    await settle()
    await click($('[data-testid="tr-toggle"]'))
    await settle()
    h.stts.at(-1)?.final('Welcome.', 'en')
    await settle(20)
    total(2)
    await h.translate.stop()
    await h.db.usage.clear()
    await settle(20)
    total(0)
    await h.translate.dispose()
  })

  it('refreshes both counters when foregrounded on a new local day', async () => {
    const h = await translateHarness()
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-caps"]'))
    const clock = vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 11, 10, 23, 59).getTime())
    try {
      await takeDailyCall(h.db, Date.now, () => 1)
      document.dispatchEvent(new Event('visibilitychange'))
      await h.translate.recover() // main.ts forwards visibilitychange to both controllers.
      await settle(20)
      expect($('[data-testid="usage-today"]').textContent).toMatch(/^1 \//)
      expect(document.body.textContent).toContain('今日のAI呼び出し 1 /')
      clock.mockReturnValue(new Date(2026, 11, 11, 0, 1).getTime())
      document.dispatchEvent(new Event('visibilitychange'))
      await h.translate.recover() // main.ts forwards visibilitychange to both controllers.
      await settle(20)
      expect($('[data-testid="usage-today"]').textContent).toMatch(/^0 \//)
      expect(document.body.textContent).toContain('今日のAI呼び出し 0 /')
    } finally {
      clock.mockRestore()
      await h.translate.dispose()
    }
  })

  it('offers a recognition retry only for a recognition error, not a daily counter failure', async () => {
    const h = await translateHarness()
    await click($('[data-testid="tr-toggle"]'))
    await settle()
    vi.spyOn(h.db.usage, 'put').mockRejectedValueOnce(new Error('private'))
    const stt = h.stts.at(-1)
    stt?.final('Good morning.', 'en')
    await settle(20)
    expect($('[data-testid="tr-status"]').textContent).toBe(STATUS_TEXT.usageFailed)
    expect(document.body.textContent).toContain('今日のAI呼び出し 0 /')
    expect(document.querySelector('[data-testid="tr-retry"]')).toBeNull()
    stt?.emit({ type: 'status', status: { kind: 'gaveUp', reason: STT_REASON.gaveUp } })
    await settle()
    await click($('[data-testid="tr-retry"]'))
    expect(stt?.restarted).toBe(1)
    await h.translate.stop()
  })

  it('a stop whose mic close failed: error card with 再試行 (close only), start disabled until it closes', async () => {
    const h = await translateHarness(configured({ mic: 'phone' }))
    await h.controller.startSession({ modeId: 'conversation', mic: 'phone' })
    h.controller.patchLive({ transcript: [{ id: 1, at: 10, speaker: 'other', text: '講義の教科書', final: true }] })
    await h.controller.end()
    await h.store.refreshSessions()
    await settle()
    const card = () => document.querySelector('[data-testid=mode-suggestion]')
    expect(card()).toBeTruthy()
    await h.translate.start('glasses')
    await settle()
    expect(card()).toBeNull()
    h.fb.setFailClose(true)
    await click($('[data-testid="tr-toggle"]'))
    await new Promise((r) => setTimeout(r, 2500))
    await settle()
    expect(h.translate.getTranslateState()).toMatchObject({ running: false, closeError: true })
    expect(card()).toBeNull()
    h.env.nav.selectTab('settings')
    await settle()
    // The real main controller refuses a hold until the translation microphone closes.
    vi.spyOn(h.controller, 'holdStarts').mockReturnValueOnce(null)
    await ion($('[data-field="privateMode"]'), 'ionChange', { checked: true })
    expect(h.overlays.toasts.at(-1)?.message).toContain('翻訳画面の「再試行」')
    expect(h.store.get().settings.privateMode).toBe(false)
    h.env.nav.selectTab('translate')
    await settle()
    expect($('[data-testid="tr-close-error"]').textContent).toContain('グラスのマイク')
    expect($('[data-testid="mic-segment"]').getAttribute('value')).toBe('phone')
    expect(h.store.get().settings.mic).toBe('phone')
    expect($('[data-testid="tr-status"]').textContent).toContain(STATUS_TEXT.micCloseError)
    expect(disabled($('[data-testid="tr-toggle"]'))).toBe(true)
    h.fb.setFailClose(false)
    const opens = h.fb.audio.filter((a) => a.open).length
    await click($('[data-testid="tr-retry-close"]'))
    await settle()
    expect(h.fb.audio.filter((a) => a.open)).toHaveLength(opens)
    expect(h.fb.audio.at(-1)?.open).toBe(false)
    expect(h.translate.getTranslateState().closeError).toBe(false)
    expect(card()).toBeTruthy()
    expect(document.querySelector('[data-testid="tr-close-error"]')).toBeNull()
    expect(disabled($('[data-testid="tr-toggle"]'))).toBe(false)
  })

  it('T2: a refused start shows the §17.3 text as a toast', async () => {
    const h = await translateHarness(configured(), { refuse: REFUSAL.session })
    await click($('[data-testid="tr-toggle"]'))
    await settle()
    expect(h.translate.getTranslateState().running).toBe(false)
    expect(h.overlays.toasts.at(-1)).toMatchObject({ message: REFUSAL.session, tone: 'danger' })
  })

  it('without settings: start disabled, setup buttons open the AI / 音声認識 lists', async () => {
    await translateHarness({ ...parseSettings(''), onboarded: true })
    expect(disabled($('[data-testid="tr-toggle"]'))).toBe(true)
    await click($('[data-testid="tr-setup-llm"]'))
    expect($('[data-testid="provider-list"]')).toBeTruthy()
  })

  it('Start follows the translation AI (SPEC §8.1): own valid record without a default → enabled', async () => {
    const h = await translateHarness(ownUseRecord(configured(), 'translate', { dropDefault: true }))
    expect(document.querySelector('[data-testid="tr-setup-llm"]')).toBeNull()
    expect(disabled($('[data-testid="tr-toggle"]'))).toBe(false)
    expect(document.body.textContent).toContain('AI: 専用')
    await click($('[data-testid="tr-toggle"]'))
    await settle()
    expect(h.translate.getTranslateState().running).toBe(true)
  })

  it('Start follows the translation AI: own record without a key → setup card, disabled', async () => {
    await translateHarness(ownUseRecord(configured(), 'translate', { keyless: true }))
    expect($('[data-testid="tr-setup-llm"]')).toBeTruthy()
    expect(disabled($('[data-testid="tr-toggle"]'))).toBe(true)
  })

  it('outside the Even app: warning and start disabled', async () => {
    await translateHarness(configured(), { bridge: false })
    expect(disabled($('[data-testid="tr-toggle"]'))).toBe(true)
    expect(document.body.textContent).toContain('Evenアプリの中で開く')
  })

  it('設定 is the P0 settings screen with the 自動（多言語） hint; keys never rendered', async () => {
    const h = await translateHarness()
    h.env.nav.selectTab('settings')
    await settle()
    expect($('[data-testid="nav-selfcheck"]')).toBeTruthy()
    expect(document.body.textContent).toContain('常に「自動（多言語）」で認識')
    await click($('[data-testid="nav-llm"]'))
    await click($('[data-record]'))
    await click($('[data-testid="test-provider"]'))
    await settle()
    expect(h.controller.calls.filter((c) => c.name === 'testLlm')).toHaveLength(1)
    const html = document.documentElement.outerHTML
    expect(html).not.toContain(FAKE_LLM_KEY)
    expect(html).not.toContain(FAKE_STT_KEY)
  })
})
