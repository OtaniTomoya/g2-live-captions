import { type EvenAppBridge, EvenAppMethod, waitForEvenAppBridge } from '@evenrealities/even_hub_sdk'
import appJson from '../app.json'
import { type KeyValueStore, SETTINGS_STORAGE_KEY, UnreadableSettings } from './config'
import { AppDB } from './db'
import { startLayout } from './glasses/layout'
import { GlassesRenderer } from './glasses/renderer'
import { BridgeHost, wireFull } from './host'
import { loadRestore, type SessionBridge } from './lifecycle/controller'
import { STATUS_TEXT } from './status'
import { TranslateController } from './translate/controller'
import { mountApp, showStartup } from './ui/app'
import { demoSettings, FakeController } from './ui/fake-controller'
import { applyAppearance, confirmAction, ionicOverlays, setupIonic } from './ui/ionic'
import { AppStore } from './ui/store'

const BRIDGE_WAIT_MS = 6000
const STORAGE_WAIT_MS = 10000
const STORAGE_ERROR =
  '保存データを読み込めませんでした。スマホの空き容量とEvenアプリの接続を確認して、再試行してください。'

/** SDK 0.0.16 getLocalStorage collapses a missing native handler (undefined) into an empty store. */
export function bridgeKeyValueStore(b: Pick<EvenAppBridge, 'callEvenApp' | 'setLocalStorage'>): KeyValueStore {
  const read = async (key: string): Promise<string> => {
    const value: unknown = await withTimeout(b.callEvenApp(EvenAppMethod.GetLocalStorage, { key }))
    if (value === null) return ''
    if (typeof value !== 'string') throw new Error('設定を読み込めませんでした')
    return value
  }
  let previous: string | undefined
  return {
    get: async (key) => {
      previous = await read(key)
      return previous
    },
    set: async (key, value) => {
      try {
        // Never let a stale first-launch form overwrite settings that became readable later.
        if (previous === undefined || (await read(key)) !== previous) return false
        if (!(await withTimeout(b.setLocalStorage(key, value)))) return false
        previous = value
        return true
      } catch {
        return false
      }
    },
  }
}

async function withTimeout<T>(task: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('storage timeout')), STORAGE_WAIT_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function recovery(root: HTMLElement, broken: boolean): Promise<boolean> {
  return new Promise((resolve) => {
    const retry = () => resolve(false)
    if (!broken) return showStartup(root, STORAGE_ERROR, retry)
    showStartup(root, '保存した設定を読み取れません。再試行しても直らない場合は、設定を初期化できます。', retry, () =>
      resolve(true),
    )
  })
}

/** No live resources until all reads succeed. A late result from a timed-out attempt cannot mount. */
async function prepare(db: AppDB, kv: KeyValueStore, demo: boolean) {
  const store = await AppStore.open(kv, db)
  const restore = demo ? null : await loadRestore(db, store.get().modes, Date.now())
  return { store, restore }
}

async function start(root: HTMLElement, bridge: EvenAppBridge | null) {
  const host = bridge ? new BridgeHost(bridge as unknown as SessionBridge) : null
  const warning = host ? new GlassesRenderer(host.view('main')) : null
  let ready: Awaited<ReturnType<typeof prepare>>
  for (;;) {
    showStartup(root, '保存データを読み込んでいます…')
    const kv = bridge ? bridgeKeyValueStore(bridge) : import.meta.env.DEV ? demoSettings() : null
    if (!kv) return
    let db: AppDB | undefined
    try {
      db = import.meta.env.DEV && !bridge ? new AppDB('g2lc-demo') : new AppDB()
      ready = await withTimeout(prepare(db, kv, !bridge))
      break
    } catch (error) {
      db?.close()
      warning?.show({ layout: startLayout(), text: { main: STATUS_TEXT.startupFailed }, images: {} })
      const reset = await recovery(root, error instanceof UnreadableSettings)
      if (
        reset &&
        (await confirmAction({
          header: '設定を初期化しますか？',
          message: '設定と保存したキーをすべて削除します。会話の記録は残ります。',
          confirm: '初期化する',
          destructive: true,
        }).catch(() => false))
      ) {
        showStartup(root, '設定を初期化しています…')
        if (!(await kv.set(SETTINGS_STORAGE_KEY, ''))) await recovery(root, false)
      }
    }
  }
  warning?.dispose()
  const { store, restore } = ready
  const db = store.db
  const getSettings = () => store.get().settings
  const getModes = () => store.get().modes
  const subscribe = (fn: () => void) => store.subscribe(fn)
  const translateDeps = { getSettings, subscribeSettings: subscribe, db }
  const ui = { store, overlays: ionicOverlays, version: appJson.version, applyAppearance }
  if (import.meta.env.DEV && !host) {
    const controller = new FakeController({ db, getSettings, getModes, autoplay: true })
    const translate = new TranslateController({ ...translateDeps, bridge: null })
    mountApp(root, { ...ui, controller, translate })
    return
  }
  if (!host) return
  const { main, translate } = wireFull(
    host,
    {
      db,
      getSettings,
      updateSettings: (fn) => store.update(fn),
      getModes,
      subscribe,
      onFinalized: () => void store.refreshSessions(),
    },
    translateDeps,
  )
  try {
    await main.init(restore)
    mountApp(root, { ...ui, controller: main, translate })
  } catch {
    showStartup(root, STORAGE_ERROR, () => location.reload())
    await Promise.allSettled([main.dispose(), translate.dispose()])
    db.close()
    return
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return
    void main.recover()
    void translate.recover()
  })
}

export async function boot(root: HTMLElement) {
  setupIonic()
  if (import.meta.env.DEV && new URLSearchParams(location.search).get('demo') === '1') return start(root, null)
  showStartup(root, 'Evenアプリに接続しています…')
  const reconnect = () =>
    showStartup(root, 'Evenアプリとの接続を待っています。Evenアプリから開いてください。', () => location.reload())
  const timer = setTimeout(reconnect, BRIDGE_WAIT_MS)
  let bridge: EvenAppBridge
  try {
    bridge = await waitForEvenAppBridge()
  } catch {
    return reconnect()
  } finally {
    clearTimeout(timer)
  }
  if (!bridge) return reconnect()
  try {
    await start(root, bridge)
  } catch {
    showStartup(root, '起動できませんでした。Evenアプリとの接続を確認して、再試行してください。', () =>
      location.reload(),
    )
  }
}

const root = document.getElementById('app')
if (root) void boot(root)
