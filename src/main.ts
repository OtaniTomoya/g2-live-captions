import {
  AppLocationAccuracy,
  type EvenAppBridge,
  EvenAppMethod,
  waitForEvenAppBridge,
} from '@evenrealities/even_hub_sdk'
import appJson from '../app.json'
import { Agenda, calendarGeneration } from './agenda'
import {
  type KeyValueStore,
  newResetId,
  resetDocument,
  SETTINGS_STORAGE_KEY,
  UnreadableSettings,
  validResetId,
} from './config'
import { recoverDashboard, resetDashboard } from './dashboard-permission'
import { dashboardStorage, dashboardWarning } from './dashboard-storage'
import { AppDB } from './db'
import { startLayout } from './glasses/layout'
import { GlassesRenderer } from './glasses/renderer'
import { taskLens } from './google-task-lens'
import { BridgeHost, wireFull } from './host'
import { loadRestore, type SessionBridge } from './lifecycle/controller'
import { placeTimeout } from './place'
import { dashboardOrigin, dashboardSite } from './providers'
import { STATUS_TEXT } from './status'
import { resetTaskConnections } from './task-links'
import { TranslateController } from './translate/controller'
import { mountApp, showStartup } from './ui/app'
import { demoSettings, FakeController } from './ui/fake-controller'
import { applyAppearance, confirmAction, ionicOverlays, setupIonic, slowWrite } from './ui/ionic'
import { AppStore, deletionMessage, finishDeletion, ONEDRIVE_REMOVAL, TODOIST_REMOVAL } from './ui/store'

const BRIDGE_WAIT_MS = 6000
const NATIVE_WAIT_MS = 10000
const STORAGE_ERROR =
  '保存データを読み込めませんでした。スマホの空き容量とEvenアプリの接続を確認して、再試行してください。'

/** Never release a settings write or mic command on a timer. Only the SDK knows its outcome. */
async function awaitNative(call: Promise<boolean>, message?: string): Promise<boolean> {
  const timer = setTimeout(() => void slowWrite(call, message).catch(() => {}), NATIVE_WAIT_MS)
  try {
    return await call
  } finally {
    clearTimeout(timer)
  }
}

/** A lost reset acknowledgment can be replaced by evidence of that exact write, never an empty read. */
async function awaitReset(root: HTMLElement, write: Promise<boolean>, applied: () => Promise<boolean>, full: boolean) {
  let pending = true
  let timer: ReturnType<typeof setTimeout> | undefined
  const verified = new Promise<boolean>((resolve) => {
    const offer = () =>
      showStartup(
        root,
        full
          ? '設定とキーの削除を待っています。Evenアプリの接続を確認してください。'
          : '設定の初期化を待っています。接続を確認してから、結果を確認してください。',
        async () => {
          if (!pending) return
          showStartup(root, full ? '設定とキーの削除結果を調べています…' : '初期化の結果を調べています…')
          const ok = await applied().catch(() => false)
          if (!pending) return
          if (ok) resolve(true)
          else offer()
        },
        undefined,
        full ? '設定とキーの削除結果を確認' : '初期化の結果を確認',
      )
    timer = setTimeout(offer, NATIVE_WAIT_MS)
  })
  try {
    return await Promise.race([write, verified])
  } finally {
    pending = false
    clearTimeout(timer)
  }
}

/** SDK 0.0.16 getLocalStorage collapses a missing native handler (undefined) into an empty store. */
export function bridgeKeyValueStore(
  b: Pick<EvenAppBridge, 'callEvenApp' | 'setLocalStorage'>,
  root?: HTMLElement,
): KeyValueStore & { unchanged: () => Promise<boolean> } {
  const read = async (key: string): Promise<string> => {
    const value: unknown = await withTimeout(b.callEvenApp(EvenAppMethod.GetLocalStorage, { key }))
    if (value === null) return ''
    if (typeof value !== 'string') throw new Error('設定を読み込めませんでした')
    return value
  }
  let previous: string | undefined
  const set: KeyValueStore['set'] = async (key, value, options) => {
    try {
      // Never let a stale first-launch form overwrite settings that became readable later.
      if (previous === undefined || (await read(key)) !== previous) return false
      if (options?.stillPending && !(await options.stillPending())) return false
      const write = b.setLocalStorage(key, value)
      const ok =
        options?.reset && root
          ? await awaitReset(root, write, async () => (await read(key)) === value, options.stillPending !== undefined)
          : await awaitNative(write)
      if (ok !== true || (await read(key)) !== value) return false
      previous = value
      return true
    } catch {
      return false
    }
  }
  return {
    unchanged: async () => previous !== undefined && (await read(SETTINGS_STORAGE_KEY)) === previous,
    get: async (key, options) => {
      const value = await read(key)
      if (!options?.verifyOnly) previous = value
      return value
    },
    set,
  }
}

async function withTimeout<T>(task: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('storage timeout')), NATIVE_WAIT_MS)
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
  const restore = demo
    ? null
    : await loadRestore(db, store.get().modes, Date.now(), () => calendarGeneration(store.get().settings))
  return { store, restore }
}

/** BridgeHost queues the controller's first page behind any in-flight warning write. */
async function waitForLens(root: HTMLElement, ready: Promise<void>) {
  showStartup(root, 'グラスの画面を準備しています…')
  const timer = setTimeout(
    () =>
      showStartup(root, 'グラスからの応答を待っています。接続を確認して、再試行してください。', () =>
        location.reload(),
      ),
    BRIDGE_WAIT_MS,
  )
  try {
    await ready
  } finally {
    clearTimeout(timer)
  }
}

/** Never restore old data or resume a destructive operation silently after WebView eviction. */
async function retryDeletion(root: HTMLElement, kv: KeyValueStore, db: AppDB): Promise<void> {
  const prompt =
    'すべてのデータの削除が途中で止まりました。削除を再試行すると会話や設定が消えます。元には戻せません。カレンダーやGoogle ドライブ、Google Tasks を連携していた場合はGoogleアカウントで許可を取り消してください。' +
    TODOIST_REMOVAL +
    ONEDRIVE_REMOVAL +
    '通知メールを予約していた場合は配信元を無効にし、再開前に専用キーを変更してください。'
  let message = prompt
  for (;;) {
    const pending = await withTimeout(db.deletion.get('all'))
    if (!pending) return
    await new Promise<void>((resolve) => showStartup(root, message, resolve, undefined, '削除を再試行'))
    showStartup(root, 'データを削除しています…')
    try {
      let id = pending.id
      if (!validResetId(id)) {
        const ok = await confirmAction({
          header: 'すべてのデータを削除しますか？',
          message:
            '削除の記録が壊れています。会話や議事録、設定、保存したキーを含むすべてのデータを削除します。元には戻せません。',
          confirm: 'すべて削除',
          destructive: true,
        })
        message = prompt
        if (!ok) continue
        const replacement = newResetId()
        const repaired = await db.transaction('rw', db.deletion, async () => {
          const current = await db.deletion.get('all')
          if (!current || validResetId(current.id)) return false
          await db.deletion.put({ scope: 'all', id: replacement })
          return true
        })
        if (!repaired) continue
        id = replacement
      }
      await finishDeletion(kv, db, id)
      return
    } catch (e) {
      message = deletionMessage(e) + ONEDRIVE_REMOVAL
    }
  }
}

async function start(root: HTMLElement, bridge: EvenAppBridge | null) {
  const host = bridge
    ? new BridgeHost(bridge as unknown as SessionBridge, undefined, (call) =>
        awaitNative(
          call,
          'マイクの応答を待っています。接続を確認してください。Evenアプリを開き直すと、未保存の発言が失われることがあります。',
        ),
      )
    : null
  const warning = host ? new GlassesRenderer(host.view('main')) : null
  let releaseInput: (() => void) | undefined
  let ready: Awaited<ReturnType<typeof prepare>>
  let opening: Promise<AppDB> | undefined
  const open = async () => {
    const db = import.meta.env.DEV && !bridge ? new AppDB('g2lc-demo') : new AppDB()
    try {
      await db.open()
      return db
    } catch (error) {
      db.close()
      throw error
    }
  }
  for (;;) {
    showStartup(root, '保存データを読み込んでいます…')
    const native = bridge && bridgeKeyValueStore(bridge, root)
    const kv = native ?? (import.meta.env.DEV ? demoSettings() : null)
    if (!kv) return
    let db: AppDB | undefined
    try {
      // A native upgrade may remain blocked after close(). Reuse that open across retries.
      opening ??= open().catch((error) => {
        opening = undefined
        throw error
      })
      db = await withTimeout(opening)
      opening = undefined
      const previousDashboard = await withTimeout(db.dashboard.get('current'))
      if (native && bridge && (dashboardSite() || (previousDashboard && previousDashboard.state !== 'off'))) {
        native.dashboard = dashboardStorage(
          bridgeKeyValueStore(bridge),
          bridgeKeyValueStore(bridge),
          bridgeKeyValueStore(bridge),
          typeof navigator.locks?.request === 'function' ? navigator.locks : undefined,
        )
      }
      const deletion = await withTimeout(db.deletion.get('all'))
      if (deletion) {
        releaseInput ??= host?.holdStartupInput()
        warning?.show({ layout: startLayout(), text: { main: STATUS_TEXT.deletionPending }, images: {} })
        await retryDeletion(root, kv, db)
      }
      if (native?.dashboard) {
        try {
          await recoverDashboard(
            db,
            native.dashboard,
            typeof navigator.locks?.request === 'function' ? dashboardOrigin() : undefined,
          )
        } catch {
          db.close()
          releaseInput ??= host?.holdStartupInput()
          warning?.show({ layout: startLayout(), text: { main: STATUS_TEXT.startupFailed }, images: {} })
          await new Promise<void>((retry) => showStartup(root, dashboardWarning, retry))
          continue
        }
      }
      ready = await withTimeout(prepare(db, kv, !bridge))
      break
    } catch (error) {
      if (!(error instanceof UnreadableSettings)) db?.close()
      releaseInput ??= host?.holdStartupInput()
      warning?.show({ layout: startLayout(), text: { main: STATUS_TEXT.startupFailed }, images: {} })
      const reset = await recovery(root, error instanceof UnreadableSettings)
      if (
        reset &&
        native &&
        (await confirmAction({
          header: '設定を初期化しますか？',
          message:
            'Google Tasks と Todoist の同期先と対応付けを解除します。端末のタスクは残ります。先に場所の自動記録と要約の自動共有をオフにし、設定と保存したキー、カレンダーの連携情報を削除します。カレンダーやGoogle ドライブ、Google Tasks を連携していた場合はGoogleアカウントで許可を取り消してください。' +
            TODOIST_REMOVAL +
            ONEDRIVE_REMOVAL +
            '通知メールを予約していた場合は配信元を無効にし、再開前に専用キーを変更してください。会話と保存した場所は残ります。次の会話を始める前にプライベートモードの設定を確認してください。',
          confirm: '初期化する',
          destructive: true,
        }).catch(() => false))
      ) {
        showStartup(root, '設定を初期化しています…')
        try {
          if (!db) throw new Error('missing database')
          try {
            if (native.dashboard) await resetDashboard(db, native.dashboard, native.unchanged)
          } catch {
            db.close()
            await new Promise<void>((retry) => showStartup(root, dashboardWarning, retry))
            continue
          }
          await withTimeout(Promise.all([db.placeConsent.clear(), db.memoryGrants.clear(), resetTaskConnections(db)]))
        } catch {
          db?.close()
          await recovery(root, false)
          continue
        }
        db.close()
        if (!(await native.set(SETTINGS_STORAGE_KEY, resetDocument(newResetId()), { reset: true })))
          await recovery(root, false)
      } else db?.close()
    }
  }
  warning?.dispose()
  const { store, restore } = ready
  const db = store.db
  const getSettings = () => store.get().settings
  const getModes = () => store.get().modes
  const subscribe = (fn: () => void) => store.subscribe(fn)
  const settingsCurrent = () => store.vaultSettingsCurrent(getSettings()).catch(() => false)
  const translateDeps = { settingsCurrent, getSettings, subscribeSettings: subscribe, db }
  const ui = { store, overlays: ionicOverlays, version: appJson.version, applyAppearance }
  if (import.meta.env.DEV && !host) {
    const controller = new FakeController({ db, getSettings, getModes, autoplay: true })
    const translate = new TranslateController({ ...translateDeps, bridge: null })
    mountApp(root, { ...ui, controller, translate })
    return
  }
  if (!host || !bridge) return
  const agenda = new Agenda()
  const lensTasks = taskLens()
  const { main, translate } = wireFull(
    host,
    {
      db,
      getSettings,
      settingsCurrent,
      meetingGeneration: () => (agenda.permitsMeeting() ? calendarGeneration(getSettings()) : undefined),
      sessionContext: () => agenda.context(),
      agenda,
      lensTasks,
      resumeAgenda: agenda.resume,
      updateSettings: (fn) => store.update(fn),
      verifyWebdav: (settings, service) => store.verifyWebdav(settings, service),
      verifyGithub: (settings) => store.verifyGithub(settings),
      verifyHindsight: (settings) => store.verifyHindsight(settings),
      postprocess: store,
      locate: () => bridge.getAppLocation({ accuracy: AppLocationAccuracy.Low, timeoutMs: placeTimeout }),
      savingAI: () => Boolean(store.get().pendingAI),
      savingMic: () => Boolean(store.get().pendingMic),
      getModes,
      subscribe,
      onFinalized: () => void store.refreshSessions(),
    },
    translateDeps,
  )
  try {
    await main.init(restore)
    if (releaseInput) await waitForLens(root, main.whenLensReady())
    mountApp(root, { ...ui, controller: main, translate, agenda, lensTasks })
    releaseInput?.()
  } catch {
    showStartup(root, STORAGE_ERROR, () => location.reload())
    await Promise.allSettled([main.dispose(), translate.dispose()])
    db.close()
    return
  }
  const options = { signal: main.pageLifetime.signal }
  window.addEventListener('pagehide', () => main.suspendProcessing('page'), options)
  window.addEventListener('online', () => main.retryProcessing(), options)
  window.addEventListener('pageshow', () => main.resumeProcessing(), options)
  document.addEventListener(
    'visibilitychange',
    () => {
      if (document.visibilityState !== 'visible') {
        void main.stopAudioArchive()
        main.interruptMemory()
        return main.closeAsk()
      }
      main.resumeProcessing()
      void main.recover()
      void translate.recover()
    },
    options,
  )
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
    if (!bridge) return reconnect()
    // SDK 0.0.16 signals DOM readiness before the WebView necessarily installs its transport.
    // Check the documented runtime prerequisite without sending any native request.
    const webView = window as Window & { flutter_inappwebview?: { callHandler?: unknown } }
    let delay = 100
    while (typeof webView.flutter_inappwebview?.callHandler !== 'function') {
      await new Promise<void>((resolve) => setTimeout(resolve, delay))
      delay = Math.min(1000, delay * 2)
    }
  } catch {
    return reconnect()
  } finally {
    clearTimeout(timer)
  }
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
