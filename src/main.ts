import appJson from '../app.json'
import { AppDB } from './db'
import { mountApp } from './ui/app'
import { FakeController } from './ui/fake-controller'
import { applyAppearance, ionicOverlays, setupIonic } from './ui/ionic'
import { AppStore, browserKeyValueStore } from './ui/store'

/**
 * Startup and wiring.
 *
 * Phone UI (this PR): Ionic + Preact shell over AppStore (settings via KeyValueStore, Dexie) and
 * an AppController. Until the lifecycle PR lands, the controller is the in-memory fake and
 * settings use localStorage, so `npm run dev` is fully clickable without keys or glasses.
 *
 * Lifecycle PR replaces FakeController/browserKeyValueStore with:
 * 1. bridge = await waitForEvenAppBridge(); KeyValueStore over bridge get/setLocalStorage
 * 2. renderer.createPage() (required before the glasses mic opens)
 * 3. real controller: STT engine + audioControl, cue engine, glasses renderer, checkpoints
 * 4. on resume / visibility change: verify audio + STT socket, recreate what died
 * 5. every failure goes through status.report(); status line shows pickStatus()
 */
async function boot(): Promise<void> {
  const root = document.getElementById('app')
  if (!root) return
  setupIonic()
  const db = new AppDB()
  const store = await AppStore.open(browserKeyValueStore, db)
  const controller = new FakeController({
    getSettings: () => store.get().settings,
    getModes: () => store.get().modes,
    db,
    autoplay: true,
  })
  mountApp(root, { store, controller, overlays: ionicOverlays, version: appJson.version, applyAppearance })
}

void boot()
