import { type EvenAppBridge, waitForEvenAppBridge } from '@evenrealities/even_hub_sdk'
import { render } from 'preact'
import appJson from '../app.json'
import type { KeyValueStore } from './config'
import { AppDB } from './db'
import { wireFull } from './host'
import type { SessionBridge } from './lifecycle/controller'
import { TranslateController } from './translate/controller'
import { mountApp } from './ui/app'
import type { AppController } from './ui/controller'
import { FakeController } from './ui/fake-controller'
import { applyAppearance, ionicOverlays, setupIonic } from './ui/ionic'
import { AppStore, browserKeyValueStore } from './ui/store'

/**
 * Startup and wiring (SPEC §4, §10, §11, §17).
 *
 * 1. Wait for the Even app bridge (BRIDGE_WAIT_MS). Inside the Even app: settings live in the
 *    bridge's local storage and the real LifecycleController owns lens, mic, STT, cue engine and
 *    checkpoints. Outside it (`npm run dev` in a browser): localStorage + the in-memory
 *    FakeController, so the phone UI stays clickable without keys or glasses. A bridge that
 *    answers late unmounts the demo wiring and wires the real controller in place.
 *    Full build (§17): a BridgeHost gives the LifecycleController and the TranslateController one
 *    view each of the bridge; translation owns the lens/input/audio while its run is active. Outside
 *    the Even app translation has no bridge (start refused, warning card).
 * 2. controller.init() finalizes stale unfinished sessions and offers the newest one < 15 min.
 * 3. Page visible again → recover() on both (STT that gave up, mic that died in background).
 * 4. A session finalized anywhere (phone, glasses, SYSTEM_EXIT) refreshes the session list.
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

async function wire(root: HTMLElement, bridge: EvenAppBridge | null): Promise<() => void> {
  const db = new AppDB()
  const store = await AppStore.open(bridge ? bridgeKeyValueStore(bridge) : browserKeyValueStore, db)
  let controller: AppController
  let teardown: () => void
  let translate: TranslateController
  const translateDeps = {
    getSettings: () => store.get().settings,
    subscribeSettings: (fn: () => void) => store.subscribe(fn),
    db,
  }
  if (bridge) {
    const full = wireFull(
      bridge as unknown as SessionBridge,
      {
        db,
        getSettings: () => store.get().settings,
        updateSettings: (fn) => store.update(fn),
        getModes: () => store.get().modes,
        subscribe: (fn) => store.subscribe(fn),
        onFinalized: () => void store.refreshSessions(),
      },
      translateDeps,
    )
    const real = full.main
    const tr = full.translate
    translate = tr
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return
      void real.recover()
      void tr.recover()
    })
    await real.init()
    controller = real
    teardown = () => {}
  } else {
    const fake = new FakeController({
      getSettings: () => store.get().settings,
      getModes: () => store.get().modes,
      db,
      autoplay: true,
    })
    const tr = new TranslateController({ ...translateDeps, bridge: null })
    translate = tr
    controller = fake
    teardown = () => {
      fake.dispose()
      void tr.dispose().finally(() => db.close())
    }
  }
  mountApp(root, { store, controller, translate, overlays: ionicOverlays, version: appJson.version, applyAppearance })
  return () => {
    render(null, root)
    teardown()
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
  const unmount = await wire(root, bridge)
  // A late bridge replaces the demo controller in place (never left on FakeController in the Even app).
  if (!bridge)
    void pending
      .then(async (late) => {
        unmount()
        await wire(root, late)
      })
      .catch(() => {})
}

void boot()
