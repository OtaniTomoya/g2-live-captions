// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { EvenAppMethod } from '@evenrealities/even_hub_sdk'
import { render } from 'preact'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SETTINGS_STORAGE_KEY } from '../src/config'
import { AppDB } from '../src/db'
import { boot, bridgeKeyValueStore } from '../src/main'
import { STATUS_TEXT } from '../src/status'
import type { AppDeps } from '../src/ui/app'
import { AppStore } from '../src/ui/store'
import { fakeBridge } from './helpers/lifecycle'

const { wait, mounted, confirmAction } = vi.hoisted(() => ({
  wait: vi.fn(),
  mounted: vi.fn(),
  confirmAction: vi.fn(),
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
}))
vi.mock('../src/ui/app', async (original) => ({
  ...(await original<typeof import('../src/ui/app')>()),
  mountApp: mounted,
}))

let root: HTMLElement
function fixture() {
  const fb = fakeBridge()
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
      await vi.advanceTimersByTimeAsync(10100)
      vi.useRealTimers()
    }
    await shows('再試行')
    expect(root.textContent).not.toContain('internal detail')
    expect(root.textContent).not.toContain('初期化')
    expect(bridge.setLocalStorage).not.toHaveBeenCalled()
    expect(mounted).not.toHaveBeenCalled()
    expect(bridge.onEvenHubEvent).not.toHaveBeenCalled()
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

it('retries when the database is unavailable, without subscribing to events in the failed attempt', async () => {
  const { bridge } = fixture()
  vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => {
    throw new DOMException('cannot open', 'SecurityError')
  })
  const task = boot(root)
  await shows('再試行')
  expect(mounted).not.toHaveBeenCalled()
  expect(bridge.onEvenHubEvent).not.toHaveBeenCalled()
  expect(bridge.setLocalStorage).not.toHaveBeenCalled()
  button().click()
  await task
  expect(data().store.get().modes.length).toBeGreaterThan(1)
  expect(bridge.onEvenHubEvent).toHaveBeenCalledTimes(1)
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
  expect(bridge.setLocalStorage).not.toHaveBeenCalled()
  button('設定を初期化').click()
  await shows('空き容量')
  expect(bridge.setLocalStorage).toHaveBeenCalledWith(SETTINGS_STORAGE_KEY, '')
  expect(mounted).not.toHaveBeenCalled()
  bridge.callEvenApp.mockResolvedValue('{"onboarded":true}')
  button().click()
  await task
  expect(data().store.get().settings.onboarded).toBe(true)
})

it('can reset a confirmed broken document without resetting unrelated storage', async () => {
  const { bridge } = fixture()
  bridge.callEvenApp.mockResolvedValueOnce('[]').mockResolvedValueOnce('[]')
  confirmAction.mockResolvedValue(true)
  const task = boot(root)
  await shows('設定を初期化')
  button('設定を初期化').click()
  await task
  expect(bridge.setLocalStorage).toHaveBeenCalledExactlyOnceWith(SETTINGS_STORAGE_KEY, '')
  expect(data().store.get().settings.onboarded).toBe(false)
})

it('does not overwrite a previously unreadable document that appeared after a first-launch read', async () => {
  const { bridge } = fixture()
  bridge.callEvenApp.mockResolvedValueOnce('').mockResolvedValue('{"onboarded":true}')
  const kv = bridgeKeyValueStore(bridge)
  expect(await kv.get(SETTINGS_STORAGE_KEY)).toBe('')
  expect(await kv.set(SETTINGS_STORAGE_KEY, '{}')).toBe(false)
  expect(bridge.setLocalStorage).not.toHaveBeenCalled()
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
