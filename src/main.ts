import { waitForEvenAppBridge } from '@evenrealities/even_hub_sdk'
import appJson from '../app.json'
import type { KeyValueStore } from './config'
import { AppDB } from './db'
import { LifecycleController, type SessionBridge } from './lifecycle/controller'
import { mountApp } from './ui/app'
import type { AppController } from './ui/controller'
import { FakeController } from './ui/fake-controller'
import { applyAppearance, ionicOverlays, setupIonic } from './ui/ionic'
import { AppStore, browserKeyValueStore } from './ui/store'

/**
 * Startup and wiring (SPEC §4, §10, §11).
 *
 * 1. Wait for the Even app bridge (BRIDGE_WAIT_MS). Inside the Even app: settings live in the
 *    bridge's local storage and the real LifecycleController owns lens, mic, STT, cue engine and
 *    checkpoints. Outside it (`npm run dev` in a browser): localStorage + the in-memory
 *    FakeController, so the phone UI stays clickable without keys or glasses. A bridge that
 *    answers late reloads the page once so everything is wired to it.
 * 2. controller.init() finalizes stale unfinished sessions and offers the newest one < 15 min.
 * 3. Page visible again → controller.recover() (STT that gave up, mic that died in background).
 * 4. A session finalized anywhere (phone, glasses, SYSTEM_EXIT) refreshes the session list.
 */
const BRIDGE_WAIT_MS = 6000
const RELOADED_KEY = 'g2lc.bridgeReload'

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
  if (!bridge)
    void pending
      .then(() => {
        // At most once per tab, so a bridge that is always late cannot loop.
        if (sessionStorage.getItem(RELOADED_KEY)) return
        sessionStorage.setItem(RELOADED_KEY, '1')
        location.reload()
      })
      .catch(() => {})
  const db = new AppDB()
  const store = await AppStore.open(bridge ? bridgeKeyValueStore(bridge) : browserKeyValueStore, db)
  let controller: AppController
  if (bridge) {
    const real = new LifecycleController({
      bridge: bridge as unknown as SessionBridge,
      db,
      getSettings: () => store.get().settings,
      updateSettings: (fn) => store.update(fn),
      getModes: () => store.get().modes,
      subscribe: (fn) => store.subscribe(fn),
      onFinalized: () => void store.refreshSessions(),
    })
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void real.recover()
    })
    await real.init()
    controller = real
  } else {
    controller = new FakeController({
      getSettings: () => store.get().settings,
      getModes: () => store.get().modes,
      db,
      autoplay: true,
    })
  }
  mountApp(root, { store, controller, overlays: ionicOverlays, version: appJson.version, applyAppearance })
}

void boot()
