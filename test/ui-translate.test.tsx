// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import { parseSettings, SETTINGS_STORAGE_KEY, type Settings } from '../src/config'
import { AppDB } from '../src/db'
import { TranslateController } from '../src/translate/controller'
import { AppStore } from '../src/ui/store'
import { mountTranslateApp } from '../src/ui/translate'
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
  memStore,
  settle,
} from './helpers/ui'

let n = 0
async function translateHarness(settings: Settings = configured(), o: { bridge?: boolean } = {}) {
  document.body.innerHTML = ''
  const kv = memStore({ [SETTINGS_STORAGE_KEY]: JSON.stringify(settings) })
  const db = new AppDB(`uit-${n++}-${Date.now()}`)
  const store = await AppStore.open(kv, db)
  const fb = fakeBridge()
  const stts: FakeStt[] = []
  const transport = new StubTransport()
  const llmTests: string[] = []
  const controller = new TranslateController({
    bridge: o.bridge === false ? null : fb.bridge,
    getSettings: () => store.get().settings,
    subscribeSettings: (fn) => store.subscribe(fn),
    db,
    transport,
    textIntervalMs: 0,
    sttFactory: (record, emit, tuning) => {
      const s = new FakeStt(record, emit, tuning)
      stts.push(s)
      return s
    },
    testLlm: async (record) => {
      llmTests.push(record.id)
      return { ok: true, message: '接続できました' }
    },
  })
  const root = document.createElement('div')
  document.body.append(root)
  let overlays: FakeOverlays | null = null
  const env = mountTranslateApp(root, {
    store,
    controller,
    overlays: (getEnv) => {
      overlays = fakeOverlays(getEnv)
      return overlays
    },
    version: '9.9.9',
  })
  await settle()
  if (!overlays) throw new Error('overlays')
  return { env, store, controller, overlays: overlays as FakeOverlays, kv, fb, stts, transport, llmTests }
}

describe('translation build phone UI', () => {
  it('only 翻訳 and 設定 tabs; start is obvious and works; pairs are shown', async () => {
    const h = await translateHarness()
    const tabs = [...document.querySelectorAll('[data-tab-button]')].map((e) => e.getAttribute('data-tab-button'))
    expect(tabs).toEqual(['home', 'settings'])
    const btn = $('[data-testid="tr-toggle"]')
    expect(btn.textContent).toContain('翻訳を開始')
    expect(disabled(btn)).toBe(false)
    await click(btn)
    await settle()
    expect(h.controller.getTranslateState().running).toBe(true)
    expect($('[data-testid="tr-toggle"]').textContent).toContain('翻訳を停止')
    h.stts.at(-1)?.final('Good morning everyone.', 'en')
    await settle(20)
    expect($('[data-testid="tr-pairs"]').textContent).toContain('Good morning everyone.')
    expect($('[data-testid="tr-shown"]').textContent).toContain('訳')
    await click($('[data-testid="tr-toggle"]'))
    await settle()
    expect(h.controller.getTranslateState().running).toBe(false)
  })

  it('without settings: start disabled, setup buttons open the AI / 音声認識 lists', async () => {
    await translateHarness(parseSettings(''))
    expect(disabled($('[data-testid="tr-toggle"]'))).toBe(true)
    await click($('[data-testid="tr-setup-llm"]'))
    expect($('[data-testid="provider-list"]')).toBeTruthy()
  })

  it('outside the Even app: warning and start disabled', async () => {
    await translateHarness(configured(), { bridge: false })
    expect(disabled($('[data-testid="tr-toggle"]'))).toBe(true)
    expect(document.body.textContent).toContain('Evenアプリの中で開く')
  })

  it('設定: AI connection test goes through the real controller; keys never rendered', async () => {
    const h = await translateHarness()
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-llm"]'))
    await click($('[data-record]'))
    await click($('[data-testid="test-provider"]'))
    await settle()
    expect(h.llmTests).toHaveLength(1)
    expect(h.overlays.toasts.at(-1)).toMatchObject({ message: '接続できました', tone: 'success' })
    const html = document.documentElement.outerHTML
    expect(html).not.toContain(FAKE_LLM_KEY)
    expect(html).not.toContain(FAKE_STT_KEY)
  })
})
