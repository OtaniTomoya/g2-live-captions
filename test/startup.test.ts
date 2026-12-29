// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { EvenAppBridge, EvenAppMethod, OsEventTypeList } from '@evenrealities/even_hub_sdk'
import { render } from 'preact'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { newResetId, SETTINGS_STORAGE_KEY } from '../src/config'
import { AppDB, localDay } from '../src/db'
import { BridgeHost } from '../src/host'
import { LifecycleController } from '../src/lifecycle/controller'
import { boot, bridgeKeyValueStore } from '../src/main'
import { CALENDAR_WORKERS } from '../src/providers'
import { STATUS_TEXT } from '../src/status'
import type { AppDeps } from '../src/ui/app'
import { AppStore, finishDeletion } from '../src/ui/store'
import { fakeBridge } from './helpers/lifecycle'

const { wait, mounted, confirmAction, slowWrite } = vi.hoisted(() => ({
  wait: vi.fn(),
  mounted: vi.fn(),
  confirmAction: vi.fn(),
  slowWrite: vi.fn(async () => {}),
}))
vi.mock('@evenrealities/even_hub_sdk', async (original) => ({
  ...(await original<typeof import('@evenrealities/even_hub_sdk')>()),
  waitForEvenAppBridge: wait,
}))
vi.mock('../src/ui/ionic', () => ({
  setupIonic: vi.fn(),
  applyAppearance: vi.fn(),
  ionicOverlays: vi.fn(),
  confirmAction,
  slowWrite,
}))
vi.mock('../src/ui/app', async (original) => ({
  ...(await original<typeof import('../src/ui/app')>()),
  mountApp: mounted,
}))

let root: HTMLElement
function fixture(holdPage = false) {
  const fb = fakeBridge({ holdPage })
  const bridge = {
    ...fb.bridge,
    callEvenApp: vi.fn<() => Promise<unknown>>().mockResolvedValue(''),
    setLocalStorage: vi.fn().mockResolvedValue(true),
    onEvenHubEvent: vi.fn(fb.bridge.onEvenHubEvent),
  }
  wait.mockResolvedValue(bridge)
  return { fb, bridge }
}
function data(): AppDeps {
  expect(mounted).toHaveBeenCalledTimes(1)
  return mounted.mock.calls[0]?.[1]
}
function button(label = '再試行') {
  const el = Array.from(root.querySelectorAll<HTMLElement>('ion-button')).find((b) => b.textContent === label)
  if (!el) throw new Error('startup button missing')
  return el
}
const shows = (text: string) => vi.waitFor(() => expect(root.textContent).toContain(text))

beforeEach(() => {
  vi.stubGlobal('flutter_inappwebview', { callHandler: vi.fn() })
  root = document.createElement('div')
  document.body.appendChild(root)
  vi.spyOn(document, 'addEventListener')
})
afterEach(async () => {
  vi.useRealTimers()
  for (const [name, cb] of vi.mocked(document.addEventListener).mock.calls) {
    if (name === 'visibilitychange') document.removeEventListener(name, cb)
  }
  for (const [, deps] of mounted.mock.calls) {
    await deps.translate?.dispose()
    await deps.controller.dispose?.()
    await deps.store.db.delete()
  }
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
  render(null, root)
  root.remove()
  history.replaceState(null, '', '/')
})

it.each([5900, 6100, 60000])(
  'waits %i ms for the real bridge without ever entering demo or storing browser settings',
  async (ms) => {
    const { bridge } = fixture()
    const localWrite = vi.spyOn(Storage.prototype, 'setItem')
    let resolve!: (b: typeof bridge) => void
    wait.mockReturnValueOnce(
      new Promise((r) => {
        resolve = r
      }),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const task = boot(root)
    await vi.advanceTimersByTimeAsync(ms)
    expect(root.textContent).toContain('Evenアプリ')
    expect(root.textContent?.includes('再試行')).toBe(ms >= 6000)
    expect(mounted).not.toHaveBeenCalled()
    expect(bridge.onEvenHubEvent).not.toHaveBeenCalled()
    vi.useRealTimers()
    resolve(bridge)
    await task
    expect(data().controller.demo).toBeFalsy()
    expect(bridge.callEvenApp).toHaveBeenCalledWith(EvenAppMethod.GetLocalStorage, { key: SETTINGS_STORAGE_KEY })
    expect(bridge.onEvenHubEvent).toHaveBeenCalledTimes(1)
    expect(localWrite).not.toHaveBeenCalled()
  },
)

it('waits for the native handler even when the SDK wrapper is already ready', async () => {
  const { bridge } = fixture()
  vi.stubGlobal('flutter_inappwebview', undefined)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const task = boot(root)
  await vi.advanceTimersByTimeAsync(6100)
  const message = root.textContent
  const reads = bridge.callEvenApp.mock.calls.length
  vi.stubGlobal('flutter_inappwebview', { callHandler: vi.fn() })
  await vi.advanceTimersByTimeAsync(1100)
  vi.useRealTimers()
  await task
  expect(message).toContain('Evenアプリとの接続を待っています')
  expect(reads).toBe(0)
  expect(bridge.onEvenHubEvent).toHaveBeenCalledTimes(1)
  expect(mounted).toHaveBeenCalledTimes(1)
})

it('offers retry on a rejected bridge without showing raw errors', async () => {
  wait.mockRejectedValueOnce(new Error('internal detail'))
  await boot(root)
  expect(root.textContent).not.toContain('internal detail')
  expect(button()).toBeDefined()
  expect(mounted).not.toHaveBeenCalled()
})

it.each(['unavailable', 'reject', 'hang'])(
  'recovers once from a settings read failure (%s) without overwriting existing settings',
  async (failure) => {
    const { bridge, fb } = fixture()
    let release = () => {}
    if (failure === 'hang') {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      bridge.callEvenApp.mockReturnValueOnce(
        new Promise((resolve) => {
          release = () => resolve('')
        }),
      )
    } else if (failure === 'reject') bridge.callEvenApp.mockRejectedValueOnce(new Error('internal detail'))
    else bridge.callEvenApp.mockResolvedValueOnce(undefined)
    bridge.callEvenApp.mockResolvedValue('{"onboarded":true}')
    const task = boot(root)
    if (failure === 'hang') {
      await vi.waitFor(() => expect(bridge.callEvenApp).toHaveBeenCalled())
      await vi.advanceTimersByTimeAsync(10100)
      vi.useRealTimers()
    }
    await shows('再試行')
    expect(root.textContent).not.toContain('internal detail')
    expect(root.textContent).not.toContain('初期化')
    expect(bridge.setLocalStorage).not.toHaveBeenCalled()
    expect(mounted).not.toHaveBeenCalled()
    expect(fb.audio).toEqual([])
    await vi.waitFor(() => expect(fb.lensText()).toContain(STATUS_TEXT.startupFailed))
    const retry = button()
    retry.click()
    retry.click()
    await task
    release()
    await vi.waitFor(() => expect(fb.pages).toContain('rebuild'))
    expect(data().store.get().settings.onboarded).toBe(true)
    expect(fb.pages.filter((p) => p === 'create')).toHaveLength(1)
    expect(bridge.onEvenHubEvent).toHaveBeenCalledTimes(1)
    expect(bridge.setLocalStorage).not.toHaveBeenCalled()
    expect(
      vi.mocked(document.addEventListener).mock.calls.filter(([name]) => name === 'visibilitychange'),
    ).toHaveLength(1)
  },
)

it('allows exit but not microphone or session start from the startup error screen', async () => {
  const { bridge, fb } = fixture()
  const shutdown = vi.spyOn(bridge, 'shutDownPageContainer').mockResolvedValue(false)
  vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => {
    throw new DOMException('cannot open', 'SecurityError')
  })
  const task = boot(root)
  await shows('再試行')
  expect(mounted).not.toHaveBeenCalled()
  fb.gesture(OsEventTypeList.CLICK_EVENT)
  fb.gesture(OsEventTypeList.DOUBLE_CLICK_EVENT)
  const exitRequests = shutdown.mock.calls.length
  expect(fb.audio).toEqual([])
  expect(bridge.setLocalStorage).not.toHaveBeenCalled()
  button().click()
  await task
  expect(data().store.get().modes.length).toBeGreaterThan(1)
  expect(exitRequests).toBe(1)
  expect(shutdown).toHaveBeenCalledWith(1)
  expect(bridge.onEvenHubEvent).toHaveBeenCalledTimes(1)
  fb.gesture(OsEventTypeList.DOUBLE_CLICK_EVENT)
  await vi.waitFor(() => expect(shutdown).toHaveBeenCalledTimes(2))
})

it('waits for the glasses warning write before starting, including after a connection delay', async () => {
  const { bridge, fb } = fixture(true)
  const shutdown = vi.spyOn(bridge, 'shutDownPageContainer').mockResolvedValue(false)
  bridge.callEvenApp.mockRejectedValueOnce(new Error('read'))
  const task = boot(root)
  await shows('再試行')
  expect(fb.pages).toEqual(['create'])
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  button().click()
  await shows('グラスの画面')
  await vi.advanceTimersByTimeAsync(12000)
  vi.useRealTimers()
  try {
    await shows('グラスからの応答')
    expect(button()).toBeDefined()
    expect(fb.pages).toEqual(['create'])
    expect(mounted).not.toHaveBeenCalled()
    expect(fb.audio).toEqual([])
    fb.gesture(OsEventTypeList.DOUBLE_CLICK_EVENT)
    expect(shutdown).toHaveBeenCalledExactlyOnceWith(1)
  } finally {
    fb.releasePage()
    await task
  }
  await vi.waitFor(() => expect(fb.pages).toContain('rebuild'))
  expect(fb.pages.filter((p) => p === 'create')).toHaveLength(1)
  expect(mounted).toHaveBeenCalledTimes(1)
})

it('keeps only exit enabled until a successful rebuild actually replaces the warning', async () => {
  const { bridge, fb } = fixture()
  const start = vi.spyOn(LifecycleController.prototype, 'startSession').mockResolvedValue(undefined)
  const shutdown = vi.spyOn(bridge, 'shutDownPageContainer').mockResolvedValue(false)
  bridge.callEvenApp
    .mockRejectedValueOnce(new Error('read'))
    .mockResolvedValue('{"onboarded":true,"lensHintSeen":true}')
  let release!: () => void
  const paused = new Promise<void>((resolve) => {
    release = resolve
  })
  const rebuild = vi
    .spyOn(bridge, 'rebuildPageContainer')
    .mockResolvedValueOnce(false)
    .mockImplementationOnce(async (page) => {
      await paused
      return fb.bridge.rebuildPageContainer(page)
    })
  const task = boot(root)
  await shows('再試行')
  await vi.waitFor(() => expect(fb.lensText()).toContain(STATUS_TEXT.startupFailed))
  button().click()
  await vi.waitFor(() => expect(rebuild).toHaveBeenCalledTimes(2))
  try {
    fb.gesture(OsEventTypeList.CLICK_EVENT)
    fb.gesture(OsEventTypeList.DOUBLE_CLICK_EVENT)
    await vi.waitFor(() => expect(shutdown).toHaveBeenCalledExactlyOnceWith(1))
    expect(start).not.toHaveBeenCalled()
    expect(fb.audio).toEqual([])
    expect(mounted).not.toHaveBeenCalled()
  } finally {
    release()
    await task
  }
  fb.gesture(OsEventTypeList.CLICK_EVENT)
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1))
  expect(bridge.onEvenHubEvent).toHaveBeenCalledTimes(1)
})

it('replaces the warning directly with the restored paused page before enabling resume', async () => {
  const { bridge, fb } = fixture()
  const db = new AppDB()
  await db.sessions.add({
    id: 'previous',
    modeId: 'conversation',
    modeName: '会話',
    startedAt: 1,
    endedAt: null,
    lastActiveAt: 2,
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
  db.close()
  bridge.callEvenApp.mockRejectedValueOnce(new Error('read'))
  const resume = vi.spyOn(LifecycleController.prototype, 'resume').mockResolvedValue(undefined)
  let release!: () => void
  const paused = new Promise<void>((resolve) => {
    release = resolve
  })
  const rebuild = vi.spyOn(bridge, 'rebuildPageContainer').mockImplementationOnce(async (page) => {
    await paused
    return fb.bridge.rebuildPageContainer(page)
  })
  const task = boot(root)
  await shows('再試行')
  await vi.waitFor(() => expect(fb.lensText()).toContain(STATUS_TEXT.startupFailed))
  button().click()
  await vi.waitFor(() => expect(rebuild).toHaveBeenCalled())
  try {
    fb.gesture(OsEventTypeList.CLICK_EVENT)
    expect(resume).not.toHaveBeenCalled()
    const page = rebuild.mock.calls[0]?.[0].textObject?.map((t) => t.content).join('') ?? ''
    expect(page).toContain('一時停止中')
    expect(page.length).toBeLessThanOrEqual(1000)
  } finally {
    release()
    await task
  }
  expect(data().controller.getState().live).toMatchObject({ id: 'previous', phase: 'paused' })
  fb.gesture(OsEventTypeList.CLICK_EVENT)
  await vi.waitFor(() => expect(resume).toHaveBeenCalledExactlyOnceWith('glasses'))
  expect(rebuild).toHaveBeenCalledTimes(1)
  expect(fb.pages.filter((p) => p === 'create')).toHaveLength(1)
})

it('reuses the only pending open while an old database connection blocks the upgrade', async () => {
  const { bridge } = fixture()
  const legacy = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('g2lc', 1)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  const opening = vi.spyOn(AppDB.prototype, 'open')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const task = boot(root)
  await vi.waitFor(() => expect(opening).toHaveBeenCalled())
  const first = opening.mock.contexts[0] as AppDB
  await vi.advanceTimersByTimeAsync(10100)
  button().click()
  await vi.advanceTimersByTimeAsync(10100)
  vi.useRealTimers()
  legacy.close()
  try {
    await shows('再試行')
    button().click()
    await task
    expect(data().store.db.isOpen()).toBe(true)
    expect(bridge.onEvenHubEvent).toHaveBeenCalledTimes(1)
    expect(opening).toHaveBeenCalledTimes(1)
    expect(data().store.db).toBe(first)
  } finally {
    first.close()
  }
})

it('rolls back a partial first-run seed and retries the database on the phone', async () => {
  const { bridge } = fixture()
  bridge.callEvenApp.mockResolvedValue(null)
  const open = AppStore.open
  vi.spyOn(AppStore, 'open').mockImplementationOnce(async (kv, db) => {
    vi.spyOn(db.modes, 'bulkPut').mockImplementationOnce((async (rows: Parameters<typeof db.modes.bulkPut>[0]) => {
      if (rows[0]) await db.modes.put(rows[0])
      throw new Error('QuotaExceededError')
    }) as never)
    return open(kv, db)
  })
  const task = boot(root)
  await shows('再試行')
  expect(mounted).not.toHaveBeenCalled()
  expect(bridge.setLocalStorage).not.toHaveBeenCalled()
  const snapshot = new AppDB('g2lc')
  try {
    expect(await snapshot.modes.count()).toBe(0)
  } finally {
    snapshot.close()
  }
  button().click()
  await task
  expect(data().store.get().modes.length).toBeGreaterThan(1)
})

it('requires explicit confirmation to reset broken settings, and handles a failed write', async () => {
  const { bridge } = fixture()
  bridge.callEvenApp.mockResolvedValue('{bad')
  confirmAction.mockResolvedValueOnce(false).mockResolvedValue(true)
  bridge.setLocalStorage.mockResolvedValueOnce(false)
  const task = boot(root)
  await shows('設定を初期化')
  button('設定を初期化').click()
  await vi.waitFor(() => expect(bridge.callEvenApp).toHaveBeenCalledTimes(2))
  expect(confirmAction).toHaveBeenCalledWith(
    expect.objectContaining({ message: expect.stringContaining('Googleアカウントで許可を取り消し') }),
  )
  expect(confirmAction).toHaveBeenCalledWith(
    expect.objectContaining({ message: expect.stringContaining('MicrosoftアカウントでOneDriveの許可') }),
  )
  expect(confirmAction).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('配信元') }))
  expect(bridge.setLocalStorage).not.toHaveBeenCalled()
  button('設定を初期化').click()
  await shows('空き容量')
  expect(bridge.setLocalStorage).toHaveBeenCalledWith(SETTINGS_STORAGE_KEY, expect.stringContaining('"resetId"'))
  expect(mounted).not.toHaveBeenCalled()
  bridge.callEvenApp.mockResolvedValue('{"onboarded":true}')
  button().click()
  await task
  expect(data().store.get().settings.onboarded).toBe(true)
})

it.each(['normal', 'privacy', 'selected'])(
  'can reset a confirmed broken document without resetting unrelated storage (%s)',
  async (state) => {
    const { bridge } = fixture()
    const previous = new AppDB()
    if (state !== 'normal') await previous.deletion.put({ scope: 'privacy', id: newResetId() })
    if (state === 'selected') {
      await previous.caldavEpoch.put({ id: 'current', revision: crypto.randomUUID() })
      await previous.taskSelections.put({
        service: 'caldav',
        account: 'private',
        list: 'work',
        generation: 'work',
        importStamp: 'old',
      })
      await previous.todoistEpoch.put({ id: 'current', revision: crypto.randomUUID() })
      await previous.taskSelections.put({
        service: 'todoist',
        account: 'personal',
        list: 'project',
        generation: 'project',
        importStamp: 'old',
      })
      await previous.googleTasksEpoch.put({ id: 'current', revision: 'owner' })
      await previous.taskSelections.put({
        service: 'google',
        account: 'owner',
        list: 'list',
        generation: 'old',
        importStamp: 'old',
      })
    }
    await previous.placeConsent.put({ id: 'location', generation: crypto.randomUUID() })
    await previous.places.put({ sessionId: 's', version: 'v', kind: 'label', label: '場所' })
    previous.close()
    let value = '[]'
    bridge.callEvenApp.mockImplementation(async () => value)
    bridge.setLocalStorage.mockImplementation(async (_: string, next: string) => {
      value = next
      return true
    })
    confirmAction.mockResolvedValue(true)
    const task = boot(root)
    await shows('設定を初期化')
    button('設定を初期化').click()
    await task
    expect(bridge.setLocalStorage).toHaveBeenCalledExactlyOnceWith(SETTINGS_STORAGE_KEY, value)
    expect(await data().store.db.placeConsent.count()).toBe(0)
    expect(data().store.get().settings.privateMode).toBe(state !== 'normal')
    expect(await data().store.db.taskSelections.count()).toBe(0)
    expect((await data().store.db.caldavEpoch.get('current'))?.revision).toBeNull()
    expect((await data().store.db.todoistEpoch.get('current'))?.revision).toBeNull()
    expect((await data().store.db.googleTasksEpoch.get('current'))?.revision).toBeNull()
    expect(await data().store.db.places.count()).toBe(1)
    expect(JSON.parse(value)).toEqual({ version: 2, resetId: expect.any(String) })
    expect(data().store.get().settings.onboarded).toBe(false)
  },
)

it('does not overwrite a previously unreadable document that appeared after a first-launch read', async () => {
  const { bridge } = fixture()
  bridge.callEvenApp.mockResolvedValueOnce('').mockResolvedValue('{"onboarded":true}')
  const kv = bridgeKeyValueStore(bridge)
  expect(await kv.get(SETTINGS_STORAGE_KEY)).toBe('')
  expect(await kv.set(SETTINGS_STORAGE_KEY, '{}')).toBe(false)
  expect(bridge.setLocalStorage).not.toHaveBeenCalled()
})

it('does not reopen settings while a confirmed reset is still pending', async () => {
  const { bridge } = fixture()
  let value = '[]'
  bridge.callEvenApp.mockImplementation(async () => value)
  let release!: () => void
  const paused = new Promise<void>((resolve) => {
    release = resolve
  })
  bridge.setLocalStorage.mockImplementation(async (_: string, next: string) => {
    await paused
    value = next
    return true
  })
  confirmAction.mockResolvedValue(true)
  const task = boot(root)
  await shows('設定を初期化')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  button('設定を初期化').click()
  await vi.waitFor(() => expect(bridge.setLocalStorage).toHaveBeenCalledTimes(1))
  await vi.advanceTimersByTimeAsync(20100)
  vi.useRealTimers()
  expect(mounted).not.toHaveBeenCalled()
  expect(root.textContent).toContain('初期化の結果を確認')
  expect(slowWrite).not.toHaveBeenCalled()
  release()
  await task
  expect(data().store.get().settings.onboarded).toBe(false)
  expect(bridge.setLocalStorage).toHaveBeenCalledTimes(1)
})

it('can independently verify an applied reset with a lost acknowledgment, never by treating a missing value as success', async () => {
  const { bridge } = fixture()
  let value: unknown = '[]'
  bridge.callEvenApp.mockImplementation(async () => value)
  let release!: (ok: boolean) => void
  bridge.setLocalStorage.mockImplementation(
    () =>
      new Promise<boolean>((resolve) => {
        release = resolve
      }),
  )
  confirmAction.mockResolvedValue(true)
  const task = boot(root)
  await shows('設定を初期化')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  button('設定を初期化').click()
  await vi.waitFor(() => expect(bridge.setLocalStorage).toHaveBeenCalledTimes(1))
  await vi.advanceTimersByTimeAsync(11000)
  vi.useRealTimers()
  const marker = bridge.setLocalStorage.mock.calls[0]?.[1]
  const label = '初期化の結果を確認'
  const partial = JSON.stringify({ ...JSON.parse(marker), llmProviders: [{ old: true }] })
  for (const absent of [undefined, null, '', '{"version":2,"resetId":"unrelated"}', partial]) {
    value = absent
    button(label).click()
    await shows(label)
    expect(mounted).not.toHaveBeenCalled()
  }
  value = marker
  button(label).click()
  await task
  release(false)
  await Promise.resolve()
  expect(data().store.get().settings.onboarded).toBe(false)
  expect(bridge.setLocalStorage).toHaveBeenCalledTimes(1)
  expect(bridge.onEvenHubEvent).toHaveBeenCalledTimes(1)
})

it('uses the pinned SDK storage request shape while keeping a missing handler distinct from empty data', async () => {
  const { bridge } = fixture()
  bridge.callEvenApp.mockResolvedValue(undefined)
  expect(await EvenAppBridge.prototype.getLocalStorage.call(bridge, SETTINGS_STORAGE_KEY)).toBe('')
  await expect(bridgeKeyValueStore(bridge).get(SETTINGS_STORAGE_KEY)).rejects.toThrow()
  expect(bridge.callEvenApp.mock.calls[0]).toEqual([EvenAppMethod.GetLocalStorage, { key: SETTINGS_STORAGE_KEY }])
  expect(bridge.callEvenApp.mock.calls[1]).toEqual(bridge.callEvenApp.mock.calls[0])
})

it.each(['main', 'translate'] as const)(
  'warns on the phone about a stalled %s mic command without unblocking it',
  async (owner) => {
    const { bridge } = fixture()
    const views = vi.spyOn(BridgeHost.prototype, 'view')
    await boot(root)
    const view = views.mock.results[views.mock.calls.findIndex(([who]) => who === owner)]?.value
    expect(view).toBeDefined()
    let release = () => {}
    const pending = new Promise<boolean>((resolve) => {
      release = () => resolve(false)
    })
    const mic = vi.spyOn(bridge, 'audioControl').mockReturnValueOnce(pending)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const replied = vi.fn()
    const done = view.audioControl(false).then(replied)
    try {
      await vi.advanceTimersByTimeAsync(9900)
      expect(slowWrite).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(10200)
      expect(slowWrite).toHaveBeenCalledTimes(1)
      expect(slowWrite).toHaveBeenCalledWith(pending, expect.stringContaining('マイク'))
      expect(slowWrite).toHaveBeenCalledWith(pending, expect.stringContaining('未保存の発言'))
      expect(replied).not.toHaveBeenCalled()
      expect(mic).toHaveBeenCalledTimes(1)
    } finally {
      release()
      await done
      vi.useRealTimers()
    }
    expect(replied).toHaveBeenCalledWith(false)
  },
)

it.each(['mic', 'storage'])(
  'the %s delay notice can be dismissed without confirming a native command',
  async (kind) => {
    const { toastController } = await import('@ionic/core/components')
    const ionic = await vi.importActual<typeof import('../src/ui/ionic')>('../src/ui/ionic')
    let release = () => {}
    const pending = new Promise<boolean>((resolve) => {
      release = () => resolve(false)
    })
    const present = vi.fn(async () => {})
    const dismiss = vi.fn(async () => true)
    const onWillDismiss = () => new Promise<void>(() => {})
    const create = vi
      .spyOn(toastController, 'create')
      .mockResolvedValue({ present, dismiss, onWillDismiss } as unknown as HTMLIonToastElement)
    const notice = ionic.slowWrite(pending, kind === 'mic' ? 'マイクの応答待ち' : undefined)
    await vi.waitFor(() => expect(present).toHaveBeenCalledOnce())
    try {
      expect(create.mock.calls[0]?.[0]).toMatchObject({
        buttons: [{ text: '案内を閉じる', role: 'cancel' }],
        position: kind === 'mic' ? 'bottom' : 'top',
        duration: 0,
      })
      expect(dismiss).not.toHaveBeenCalled()
    } finally {
      release()
      await notice
    }
    expect(dismiss).toHaveBeenCalledOnce()
    await expect(pending).resolves.toBe(false)
  },
)

it('closing a mic notice leaves the native request pending and does not dismiss it twice', async () => {
  const { toastController } = await import('@ionic/core/components')
  const ionic = await vi.importActual<typeof import('../src/ui/ionic')>('../src/ui/ionic')
  let release = () => {}
  const pending = new Promise<boolean>((resolve) => {
    release = () => resolve(false)
  })
  const reply = vi.fn()
  const done = pending.then(reply)
  const dismiss = vi.fn()
  let close = () => {}
  const closed = new Promise<void>((resolve) => {
    close = resolve
  })
  vi.spyOn(toastController, 'create').mockResolvedValue({
    present: async () => close(),
    dismiss,
    onWillDismiss: () => closed,
  } as unknown as HTMLIonToastElement)
  await ionic.slowWrite(pending, 'マイクの応答待ち')
  expect(reply).not.toHaveBeenCalled()
  release()
  await done
  expect(reply).toHaveBeenCalledWith(false)
  expect(dismiss).not.toHaveBeenCalled()
})

it('keeps a slow native save ahead of a queued deletion so deleted settings cannot reappear', async () => {
  const { bridge } = fixture()
  let value = '{"onboarded":true}'
  bridge.callEvenApp.mockImplementation(async () => value)
  let release!: () => void
  const paused = new Promise<void>((resolve) => {
    release = resolve
  })
  bridge.setLocalStorage.mockImplementation(async (_: string, next: string) => {
    if (next) await paused
    value = next
    return true
  })
  await boot(root)
  const { store } = data()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const save = store
    .update((s) => ({ ...s, appearance: 'dark' }))
    .then(
      () => true,
      () => false,
    )
  const clear = store.deleteAll()
  await vi.advanceTimersByTimeAsync(10100)
  vi.useRealTimers()
  const pendingCalls = bridge.setLocalStorage.mock.calls.length
  release()
  await clear
  expect(await save).toBe(true)
  expect(pendingCalls).toBe(1)
  expect(slowWrite).toHaveBeenCalledTimes(1)
  expect(bridge.setLocalStorage).toHaveBeenCalledTimes(2)
  expect(JSON.parse(value)).toEqual({ version: 2, resetId: expect.any(String) })
})

it.each([null, ''])('does not accept a missing retry read (%j) as proof of a full erase', async (empty) => {
  const { bridge } = fixture()
  const original = '{"onboarded":true}'
  let value = original
  bridge.callEvenApp.mockImplementation(async () => value)
  bridge.setLocalStorage.mockResolvedValueOnce(false).mockImplementation(async (_: string, next: string) => {
    value = next
    return true
  })
  await boot(root)
  const { store } = data()
  await store.db.usage.put({ day: '2030-01-01', llmCalls: 2, costUsd: 0 })
  await expect(store.deleteAll()).rejects.toThrow('設定とキー')
  bridge.callEvenApp.mockResolvedValueOnce(empty)
  await expect(store.deleteAll()).rejects.toThrow('設定とキー')
  expect(await store.db.usage.count()).toBe(1)
  expect(value).toBe(original)
  await store.deleteAll()
  expect(await store.db.usage.count()).toBe(0)
  expect(JSON.parse(value)).toEqual({ version: 2, resetId: expect.any(String) })
})

it('lets the wearer check a full erase after a lost native reply without repeating the write', async () => {
  const { bridge } = fixture()
  let value: unknown = '{"onboarded":true}'
  bridge.callEvenApp.mockImplementation(async () => value)
  let release!: (ok: boolean) => void
  bridge.setLocalStorage.mockImplementation(
    () =>
      new Promise<boolean>((r) => {
        release = r
      }),
  )
  await boot(root)
  const { store } = data()
  await store.db.usage.put({ day: '2030-01-01', llmCalls: 2, costUsd: 0 })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const clearing = store.deleteAll()
  await vi.waitFor(() => expect(bridge.setLocalStorage).toHaveBeenCalledTimes(1))
  await vi.advanceTimersByTimeAsync(11000)
  vi.useRealTimers()
  const marker = bridge.setLocalStorage.mock.calls[0]?.[1]
  const label = '設定とキーの削除結果を確認'
  await shows(label)
  value = null
  button(label).click()
  await shows(label)
  expect(await store.db.usage.count()).toBe(1)
  value = marker
  button(label).click()
  await clearing
  release(false)
  expect(await store.db.usage.count()).toBe(0)
  expect(bridge.setLocalStorage).toHaveBeenCalledTimes(1)
  expect(JSON.parse(marker)).toEqual({ version: 2, resetId: expect.any(String) })
})

it.each([true, false])(
  'holds startup until a pending deletion is explicitly retried (settings cleared = %s)',
  async (cleared) => {
    const { bridge, fb } = fixture()
    const db = new AppDB()
    const id = '1-2-3-4'
    const marker = JSON.stringify({ version: 2, resetId: id })
    let value = cleared ? marker : '{"onboarded":true}'
    bridge.callEvenApp.mockImplementation(async () => value)
    bridge.setLocalStorage.mockImplementation(async (_: string, next: string) => {
      value = next
      return true
    })
    await db.usage.put({ day: '2030-01-01', llmCalls: 2, costUsd: 0 })
    await db.deletion.add({ scope: 'all', id })
    const open = vi.spyOn(AppStore, 'open')
    const task = boot(root)
    try {
      await shows('削除を再試行')
      expect(root.textContent).toContain('Googleアカウントで許可を取り消し')
      expect(root.textContent).toContain('MicrosoftアカウントでOneDriveの許可')
      expect(root.textContent).toContain('配信元')
      await vi.waitFor(() => expect(fb.lensText()).toContain('削除未完了'))
      fb.gesture(OsEventTypeList.CLICK_EVENT)
      expect(fb.audio).toEqual([])
      expect(open).not.toHaveBeenCalled()
      expect(bridge.setLocalStorage).not.toHaveBeenCalled()
      expect(await db.usage.count()).toBe(1)
      button('削除を再試行').click()
      await task
      expect(data().store.get().settings.onboarded).toBe(false)
      expect(await db.usage.count()).toBe(0)
      expect(await db.deletion.count()).toBe(0)
      expect(fb.pages.filter((p) => p === 'create')).toHaveLength(1)
      expect(fb.pages).toContain('rebuild')
      expect(bridge.setLocalStorage).toHaveBeenCalledTimes(cleared ? 0 : 1)
      expect(value).toBe(marker)
    } finally {
      db.close()
    }
  },
)

it('does not read settings or mount when the startup deletion check fails', async () => {
  const { bridge } = fixture()
  const open = AppDB.prototype.open
  vi.spyOn(AppDB.prototype, 'open').mockImplementationOnce(function (this: AppDB) {
    vi.spyOn(this.deletion, 'get').mockRejectedValueOnce(new Error('private'))
    return open.call(this)
  })
  const task = boot(root)
  await shows('保存データを読み込めませんでした')
  expect(root.textContent).not.toContain('private')
  expect(bridge.callEvenApp).not.toHaveBeenCalled()
  expect(bridge.setLocalStorage).not.toHaveBeenCalled()
  expect(mounted).not.toHaveBeenCalled()
  button().click()
  await task
  expect(mounted).toHaveBeenCalledTimes(1)
})

it('can repair a broken deletion record only after renewed destructive confirmation', async () => {
  const { bridge } = fixture()
  const db = new AppDB()
  let value = '{"onboarded":true}'
  bridge.callEvenApp.mockImplementation(async () => value)
  bridge.setLocalStorage.mockImplementation(async (_: string, next: string) => {
    value = next
    return true
  })
  await db.usage.put({ day: '2030-01-01', llmCalls: 2, costUsd: 0 })
  await db.deletion.add({ scope: 'all', id: 'broken' })
  confirmAction.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  const task = boot(root)
  try {
    await shows('削除を再試行')
    button('削除を再試行').click()
    await vi.waitFor(() => expect(confirmAction).toHaveBeenCalledTimes(1))
    await shows('削除を再試行')
    expect(await db.usage.count()).toBe(1)
    expect(bridge.setLocalStorage).not.toHaveBeenCalled()
    expect(mounted).not.toHaveBeenCalled()
    button('削除を再試行').click()
    await task
    expect(confirmAction).toHaveBeenCalledTimes(2)
    expect(await db.deletion.count()).toBe(0)
    expect(await db.usage.count()).toBe(0)
    expect(JSON.parse(value).resetId).toMatch(/^\d+(-\d+){3}$/)
  } finally {
    db.close()
  }
})

it.each([1, 2])('revalidates deletion after a stale native read %i before sending a write', async (delay) => {
  const db = new AppDB('parallel-clear')
  const id = '1-2-3-4'
  await db.deletion.add({ scope: 'all', id })
  const initial = '{"onboarded":true}'
  const saved = '{"appearance":"dark"}'
  let value = initial
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const write = async (_: string, next: string) => {
    value = next
    return true
  }
  let reads = 0
  const fast = fixture().bridge
  const slow = fixture().bridge
  fast.callEvenApp.mockImplementation(async () => value)
  fast.setLocalStorage.mockImplementation(write)
  slow.callEvenApp.mockImplementation(async () => {
    const snapshot = value
    if (++reads === delay) await gate
    return delay === 1 ? value : snapshot
  })
  slow.setLocalStorage.mockImplementation(write)
  try {
    const stale = finishDeletion(bridgeKeyValueStore(slow), db, id)
    await vi.waitFor(() => expect(reads).toBe(delay))
    const live = bridgeKeyValueStore(fast)
    await finishDeletion(live, db, id)
    expect(await live.set(SETTINGS_STORAGE_KEY, saved)).toBe(true)
    release()
    await expect(stale).rejects.toThrow()
    expect(slow.setLocalStorage).not.toHaveBeenCalled()
    expect(value).toBe(saved)
  } finally {
    release()
    await db.delete()
  }
})

it('does not report a save that the native store acknowledged but did not persist', async () => {
  const { bridge } = fixture()
  await boot(root)
  const { store } = data()
  await expect(store.update((s) => ({ ...s, appearance: 'dark' }))).rejects.toThrow('保存できません')
  expect(store.get().settings.appearance).toBe('auto')
  expect(bridge.setLocalStorage).toHaveBeenCalledTimes(1)
})

it('does not claim success or leave a timer behind if the read-back hangs', async () => {
  const { bridge } = fixture()
  const kv = bridgeKeyValueStore(bridge)
  await kv.get(SETTINGS_STORAGE_KEY)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  bridge.callEvenApp.mockResolvedValueOnce('').mockReturnValueOnce(new Promise(() => {}))
  const save = kv.set(SETTINGS_STORAGE_KEY, '{}')
  await vi.advanceTimersByTimeAsync(10100)
  expect(await save).toBe(false)
  expect(slowWrite).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('uses an isolated in-memory demo only when explicitly requested during development', async () => {
  const localWrite = vi.spyOn(Storage.prototype, 'setItem')
  history.replaceState(null, '', '/?demo=1')
  await boot(root)
  expect(wait).not.toHaveBeenCalled()
  expect(data().controller.demo).toBe(true)
  expect(data().store.db.name).toBe('g2lc-demo')
  await data().store.update((s) => ({ ...s, lensHintSeen: true }))
  expect(localWrite).not.toHaveBeenCalled()
})

it.each(['external', 'delayed'])(
  'keeps the native settings write guard intact across %s summary verification',
  async (reason) => {
    const { configured } = await import('./helpers/ui')
    const { bridge } = fixture()
    let raw = JSON.stringify(configured())
    bridge.callEvenApp.mockImplementation(async () => raw)
    bridge.setLocalStorage.mockImplementation(async (_: string, next: string) => {
      raw = next
      return true
    })
    const db = new AppDB('verify-summary-' + reason)
    try {
      const store = await AppStore.open(bridgeKeyValueStore(bridge), db)
      const generation = store.summaryDestination()!
      expect(generation).toBeTruthy()
      if (reason === 'external') {
        raw = JSON.stringify({ ...JSON.parse(raw), privateMode: true })
        expect(await store.verifyDestination(generation)).toBe(false)
        await expect(store.update((s) => ({ ...s, debugLog: true }))).rejects.toThrow()
        expect(bridge.setLocalStorage).not.toHaveBeenCalled()
      } else {
        const old = raw
        let release!: (value: string) => void
        const delayed = new Promise<string>((resolve) => {
          release = resolve
        })
        bridge.callEvenApp.mockReturnValueOnce(delayed)
        const verification = store.verifyDestination(generation)
        await store.update((s) => ({ ...s, privateMode: true }))
        release(old)
        expect(await verification).toBe(false)
        await store.update((s) => ({ ...s, appearance: 'dark' }))
        expect(JSON.parse(raw).appearance).toBe('dark')
      }
      expect(JSON.parse(raw).privateMode).toBe(true)
    } finally {
      await db.delete()
    }
  },
)

it('keeps automatic work alive when hidden, suspending only on pagehide', async () => {
  fixture()
  await boot(root)
  const c = data().controller as LifecycleController
  await c.whenLensReady()
  expect(c.openReader()).toBe(true)
  const interrupt = vi.spyOn(c, 'interruptMemory')
  const stop = vi.spyOn(c, 'suspendProcessing')
  const retry = vi.spyOn(c, 'retryProcessing')
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  try {
    document.dispatchEvent(new Event('visibilitychange'))
    expect(interrupt).toHaveBeenCalledOnce()
    expect(stop).not.toHaveBeenCalled()
    window.dispatchEvent(new Event('online'))
    expect(retry).toHaveBeenCalled()
    window.dispatchEvent(new Event('pagehide'))
    expect(stop).toHaveBeenCalledOnce()
    expect(stop).toHaveBeenCalledWith('page')
    expect(c.getState().reading).toBe(false)
    await c.dispose()
    retry.mockClear()
    window.dispatchEvent(new Event('online'))
    expect(retry).not.toHaveBeenCalled()
  } finally {
    visibility.mockRestore()
  }
})

it.each(['same', 'changed', 'removed', 'wrongWorker', 'zone', 'previousDay'])(
  '§97 boot validates the original paired meeting %s',
  async (kind) => {
    const { bridge } = fixture()
    const origin = 'https://calendar.invalid'
    const now = Date.now() - (kind === 'previousDay' ? 86400000 : 0)
    const generation = newResetId()
    vi.stubGlobal('origin', 'https://app.invalid')
    const workers = CALENDAR_WORKERS as Set<string>
    workers.add(kind === 'wrongWorker' ? 'https://replacement.invalid' : origin)
    const calendar =
      kind === 'removed'
        ? null
        : {
            origin,
            generation: kind === 'changed' ? newResetId() : generation,
            envelope: 'a'.repeat(16) + '.' + 'b'.repeat(32),
          }
    bridge.callEvenApp.mockResolvedValue(JSON.stringify({ calendar }))
    const db = new AppDB()
    await db.sessions.add({
      id: 'previous',
      modeId: 'conversation',
      modeName: '会話',
      startedAt: now,
      endedAt: null,
      lastActiveAt: now,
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

    await db.meetings.put({
      sessionId: 'previous',
      startedAt: now,
      generation,
      day: localDay(now),
      zone: kind === 'zone' ? 'wrong' : Intl.DateTimeFormat().resolvedOptions().timeZone,
      text: '合成の会議',
    })
    db.close()
    try {
      await boot(root)
      expect(data().store.get().settings.calendar).toEqual(calendar)
      expect(data().controller.getState().live?.id).toBe('previous')
      expect(await data().store.db.meetings.count()).toBe(kind === 'same' ? 1 : 0)
    } finally {
      workers.delete(origin)
      workers.delete('https://replacement.invalid')
    }
  },
)

it('§251 keeps revoked Todoist credentials out of a stale settings write after verification', async () => {
  const { bridge } = fixture()
  let raw = ''
  bridge.callEvenApp.mockImplementation(async () => raw)
  bridge.setLocalStorage.mockImplementation(async (_: string, next: string) => {
    raw = next
    return true
  })
  const db = new AppDB(crypto.randomUUID())
  try {
    const first = await AppStore.open(bridgeKeyValueStore(bridge), db)
    const record = { apiKey: 'a'.repeat(40), generation: crypto.randomUUID() }
    await first.update((s) => ({ ...s, todoist: record }))
    const stale = await AppStore.open(bridgeKeyValueStore(bridge), db)
    const screen = stale.forScreens(() => true)
    const saved = stale.get().settings
    expect(await screen.verifyTodoist(saved)).toBe(true)
    await first.update((s) => ({ ...s, todoist: null }))
    expect(await screen.verifyTodoist(saved)).toBe(false)
    await expect(stale.update((s) => ({ ...s, appearance: 'dark' }))).rejects.toThrow()
    expect(JSON.parse(raw).todoist).toBeNull()
  } finally {
    await db.delete()
  }
})

it.each(['privacy', 'delete', 'interrupted', 'unsupported', 'stale', 'downgrade'] as const)(
  'isolates widget writes and retries cleanup on %s',
  async (reason) => {
    const { DASHBOARD_ORIGINS } = await import('../src/providers')
    const { briefKey, versionKey } = await import('../src/dashboard-package')
    const { dirtyKey, dashboardWarning } = await import('../src/dashboard-storage')
    const site = 'https://dashboard.example.invalid'
    const sites = DASHBOARD_ORIGINS as Set<string>
    if (reason !== 'downgrade') sites.add(site)
    vi.stubGlobal('origin', 'https://app.example.invalid')
    const generation = crypto.randomUUID()
    const prior = new AppDB()
    try {
      await prior.dashboard.put({ id: 'current', state: 'active', origin: site, generation, tasks: true, recap: false })
    } finally {
      prior.close()
    }
    try {
      const { bridge } = fixture()
      const values = new Map([
        [SETTINGS_STORAGE_KEY, '{"onboarded":true}'],
        [briefKey, '以前の内容'],
        [versionKey, '1'],
      ])
      if (reason === 'stale') values.set(SETTINGS_STORAGE_KEY, '{bad')
      let locked = false
      let protectedWrite = false
      if (reason === 'interrupted') values.set(dirtyKey, '1')
      vi.stubGlobal(
        'navigator',
        Object.create(navigator, {
          userAgent: { value: navigator.userAgent },
          locks: {
            value:
              reason === 'unsupported'
                ? undefined
                : {
                    request: async (_name: string, work: () => Promise<void>) => {
                      locked = true
                      try {
                        await work()
                      } finally {
                        locked = false
                      }
                    },
                  },
          },
        }),
      )
      bridge.callEvenApp.mockImplementation(
        async (...args: unknown[]) => values.get((args[1] as { key: string }).key) ?? '',
      )
      let fail = true
      bridge.setLocalStorage.mockImplementation(async (key: string, value: string) => {
        if (key === SETTINGS_STORAGE_KEY) protectedWrite = locked
        if (fail && key === briefKey) return false
        values.set(key, value)
        return true
      })
      const opening = boot(root)
      if (reason === 'stale') {
        await shows('設定を初期化')
        fail = false
        values.set(SETTINGS_STORAGE_KEY, '{"onboarded":true}')
        confirmAction.mockResolvedValue(true)
        button('設定を初期化').click()
        await vi.waitFor(() => expect(root.textContent).not.toContain('設定を初期化'))
        button().click()
        await opening
        expect(values.get(briefKey)).toBe('以前の内容')
        expect(bridge.setLocalStorage).not.toHaveBeenCalled()
        return
      }
      if (reason === 'interrupted' || reason === 'unsupported' || reason === 'downgrade') {
        await shows(dashboardWarning)
        expect(mounted).not.toHaveBeenCalled()
        fail = false
        button().click()
      }
      await opening
      const store = data().store
      if (reason === 'delete') {
        await expect(store.deleteAll()).rejects.toThrow(dashboardWarning)
        expect(await store.db.deletion.get('all')).toBeDefined()
        fail = false
        await store.deleteAll()
        expect(await store.db.deletion.get('all')).toBeUndefined()
      } else if (reason === 'privacy') {
        fail = false
        await store.update((s) => ({ ...s, privateMode: true }))
        expect(JSON.parse(values.get(SETTINGS_STORAGE_KEY)!).privateMode).toBe(true)
        expect(protectedWrite).toBe(true)
      } else expect(values.get(SETTINGS_STORAGE_KEY)).toBe('{"onboarded":true}')
      if (reason !== 'interrupted') {
        const value = await store.db.dashboard.get('current')
        expect(value?.state).toBe('off')
        expect(value?.generation).not.toBe(generation)
      }
      for (const k of [briefKey, versionKey, dirtyKey]) expect(values.get(k)).toBe('')
    } finally {
      sites.delete(site)
    }
  },
)

it('rechecks the dashboard snapshot after a slow native read before enabling the widget', async () => {
  const { dashboardStorage } = await import('../src/dashboard-storage')
  const { briefKey, versionKey } = await import('../src/dashboard-package')
  const values = new Map<string, string>()
  let active = true
  const { bridge } = fixture()
  bridge.callEvenApp.mockImplementation(async (...args: unknown[]) => {
    const key = (args[1] as { key: string }).key
    if (key === versionKey && values.get(briefKey)) active = false
    return values.get(key) ?? ''
  })
  bridge.setLocalStorage.mockImplementation(async (key: string, value: string) => {
    values.set(key, value)
    return true
  })
  const store = () => bridgeKeyValueStore(bridge)
  const dashboard = dashboardStorage(store(), store(), store(), {
    request: (_name: string, work: () => Promise<void>) => work(),
  } as LockManager)
  await expect(dashboard.publish(async () => (active ? '新しい内容' : '取消'))).rejects.toThrow()
  expect(bridge.setLocalStorage).not.toHaveBeenCalledWith(versionKey, '1')
  expect(values.get(briefKey)).toBe('')
})
