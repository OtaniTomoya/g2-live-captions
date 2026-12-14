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
 *
 * Wiring notes (from the module PRs):
 * 1. bridge = await waitForEvenAppBridge()
 * 2. settings = await loadSettings(bridge-backed store); mount the phone settings form
 * 3. renderer.createPage()  (required before the glasses mic opens)
 * 4. start STT engine; bridge.audioControl(true, source)
 * 5. onEvenHubEvent: audioEvent → stt.push; input → toAction → ask / preset / mic / exit
 * 6. STT handlers → TranscriptStore → renderer.setCaption
 * 7. CueEngine (src/cues/engine.ts) fed with STT partials/finals/utterance ends; its events →
 *    cue view (lens), phone, status.report('llm', …); quick actions → engine.runAction
 * 8. On resume / visibility change: verify audio + STT socket, recreate what died.
 *    On exit: audioControl(false), stt.stop(), unsubscribe, renderer.dispose().
 * 9. Settings saved mid-session: restart STT (resets the reconnect budget); LLM picks up new
 *    settings on the next ask.
 * 10. Every failure (mic, STT, settings, LLM) goes through status.report(); the status line
 *    shows pickStatus(). AI output goes only to the AI pane.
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
