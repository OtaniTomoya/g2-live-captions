import { waitForEvenAppBridge } from '@evenrealities/even_hub_sdk'
import appJson from '../app.json'
import type { KeyValueStore } from './config'
import { AppDB } from './db'
import { type TranslateBridge, TranslateController } from './translate/controller'
import { applyAppearance, ionicOverlays, setupIonic } from './ui/ionic'
import { AppStore, browserKeyValueStore } from './ui/store'
import { mountTranslateApp } from './ui/translate'

/**
 * Startup — translation priority build (SPEC §16).
 *
 * 1. Wait for the Even app bridge (BRIDGE_WAIT_MS). Outside the Even app it never comes: the UI
 *    still opens (settings work, start is disabled). A bridge that shows up late reloads the page
 *    so everything is wired to it.
 * 2. Settings live in the bridge's local storage inside the Even app, localStorage otherwise.
 * 3. TranslateController owns lens, mic, STT and LLM; the phone UI reads its state.
 * 4. Page visible again → controller.recover() reopens a mic that died while in background.
 */
const BRIDGE_WAIT_MS = 6000

interface BridgeStorage {
  getLocalStorage(k: string): Promise<string>
  setLocalStorage(k: string, v: string): Promise<boolean>
}

function bridgeKeyValueStore(b: BridgeStorage): KeyValueStore {
  return {
    get: async (k) => (await b.getLocalStorage(k)) ?? '',
    set: (k, v) => b.setLocalStorage(k, v),
  }
}

async function boot(): Promise<void> {
  const root = document.getElementById('app')
  if (!root) return
  setupIonic()
  const pending = waitForEvenAppBridge()
  const bridge = await Promise.race([
    pending,
    new Promise<null>((r) => setTimeout(() => r(null), BRIDGE_WAIT_MS)),
  ]).catch(() => null)
  if (!bridge) void pending.then(() => location.reload()).catch(() => {})
  const db = new AppDB()
  const kv = bridge ? bridgeKeyValueStore(bridge) : browserKeyValueStore
  const store = await AppStore.open(kv, db)
  const controller = new TranslateController({
    bridge: bridge as TranslateBridge | null,
    getSettings: () => store.get().settings,
    subscribeSettings: (fn) => store.subscribe(fn),
    db,
  })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void controller.recover()
  })
  mountTranslateApp(root, { store, controller, overlays: ionicOverlays, version: appJson.version, applyAppearance })
}

void boot()
