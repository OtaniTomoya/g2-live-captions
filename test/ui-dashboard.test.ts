// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { Agenda } from '../src/agenda'
import { briefKey, versionKey } from '../src/dashboard-package'
import { dashboardStorage } from '../src/dashboard-storage'
import { DASHBOARD_ORIGINS } from '../src/providers'
import { $, byText, click, configured, harness, ion, memStore, top } from './helpers/ui'

const site = 'https://dashboard.example.invalid'
const origins = DASHBOARD_ORIGINS as Set<string>
afterEach(() => {
  origins.delete(site)
  vi.unstubAllGlobals()
})
async function setup(agenda?: Agenda) {
  origins.add(site)
  vi.stubGlobal('origin', 'https://app.example.invalid')
  const locks = { request: (_name: string, work: () => Promise<void>) => work() } as LockManager
  vi.stubGlobal(
    'navigator',
    Object.create(navigator, { userAgent: { value: navigator.userAgent }, locks: { value: locks } }),
  )
  const h = agenda
    ? await harness(
        {
          ...configured(),
          calendar: {
            origin: 'https://calendar.invalid',
            generation: '1-2-3-4',
            envelope: 'A'.repeat(16) + '.' + 'b'.repeat(32),
          },
        },
        '9.9.9',
        agenda,
      )
    : await harness()
  const local = memStore()
  h.kv.dashboard = dashboardStorage(local, local, local, locks)
  h.env.nav.selectTab('settings')
  await vi.waitFor(() => expect($('[data-testid="nav-dashboard"]')).toBeTruthy())
  await click($('[data-testid="nav-dashboard"]'))
  await vi.waitFor(() => expect(top().textContent).toContain('オフ'))
  if (!agenda) await ion(byText('やること', 'ion-toggle'), 'ionChange', { checked: true })
  return { ...h, local }
}
it('requires confirmation for local tasks and erases on disable', async () => {
  const h = await setup()
  h.overlays.confirmAnswers.push(false)
  await click(byText('表示内容を確認して許可'))
  expect(h.overlays.confirmMessages.at(-1)).toContain(site)
  expect(await h.db.dashboard.count()).toBe(0)
  await click(byText('表示内容を確認して許可'))
  await vi.waitFor(() => expect(top().textContent).toContain('オン'))
  expect(h.local.data[briefKey]).toContain('やること')
  expect(h.local.data[briefKey]).not.toContain('要約')
  await h.db.tasks.add({
    id: 'test',
    title: '準備する',
    createdAt: Date.now(),
    category: '個人',
    status: 'open',
    urgent: false,
    due: null,
    revision: 1,
  })
  const refresh = vi.spyOn(h.env.store, 'refreshDashboard')
  await click(byText('今すぐ更新'))
  expect(refresh).toHaveBeenCalledTimes(1)
  await refresh.mock.results[0]?.value
  await vi.waitFor(() => expect(h.local.data[briefKey]).toContain('準備する'))
  await vi.waitFor(() => expect(byText('解除して端末の表示内容を消去').hasAttribute('disabled')).toBe(false))
  await click(byText('解除して端末の表示内容を消去'))
  await vi.waitFor(() => expect(top().textContent).toContain('オフ'))
  expect(h.local.data[briefKey]).toBe('')
})
it.each(['hide', 'leave'])('discards approval after %s', async (event) => {
  const h = await setup()
  vi.spyOn(h.overlays, 'confirm').mockImplementationOnce(async () => {
    if (event === 'hide') window.dispatchEvent(new Event('pagehide'))
    else h.env.nav.selectTab('today')
    return true
  })
  await click(byText('表示内容を確認して許可'))
  expect(await h.db.dashboard.count()).toBe(0)
  expect(h.local.data[briefKey]).toBeUndefined()
})

it('restarts after page return and cleans up the subscription', async () => {
  const h = await setup()
  await click(byText('表示内容を確認して許可'))
  await vi.waitFor(() => expect(top().textContent).toContain('オン'))
  const warn = vi.fn()
  const stop = h.env.store.observeDashboard(h.controller, warn)
  try {
    await vi.waitFor(() => expect(h.local.data[briefKey]).toContain('0件'))
    window.dispatchEvent(new Event('pagehide'))
    await h.db.tasks.add({
      id: 'test',
      title: '準備する',
      createdAt: Date.now(),
      category: '個人',
      status: 'open',
      urgent: false,
      due: null,
      revision: 1,
    })
    window.dispatchEvent(new Event('pageshow'))
    await vi.waitFor(() => expect(h.local.data[briefKey]).toContain('準備する'))
    await h.db.tasks.update('test', { title: '確認する' })
    await vi.waitFor(() => expect(h.local.data[briefKey]).toContain('確認する'))
    expect(warn).not.toHaveBeenCalled()
  } finally {
    stop?.()
  }
})

import { bindDashboard } from '../src/dashboard-refresh'

it('does not restart on unrelated settings notifications between pagehide and pageshow', async () => {
  const h = await setup()
  const start = vi.fn()
  let notify = () => {}
  const stop = bindDashboard(
    h.controller,
    () => h.store.get().settings,
    (fn) => {
      notify = fn
      return () => {}
    },
    start,
  )
  try {
    expect(start).toHaveBeenCalledTimes(1)
    window.dispatchEvent(new Event('pagehide'))
    notify()
    expect(start).toHaveBeenCalledTimes(1)
    window.dispatchEvent(new Event('pageshow'))
    expect(start).toHaveBeenCalledTimes(2)
  } finally {
    stop()
  }
  notify = () => {}
})
it('keeps an authorized refresh alive across phone navigation', async () => {
  const h = await setup()
  await click(byText('表示内容を確認して許可'))
  await vi.waitFor(() => expect(top().textContent).toContain('オン'))
  h.local.data[briefKey] = '古い表示'
  const set = h.local.set.bind(h.local)
  vi.spyOn(h.local, 'set').mockImplementation(async (key, value, opts) => {
    const ok = await set(key, value, opts)
    if (key === versionKey && value === '') h.env.nav.selectTab('today')
    return ok
  })
  const refresh = vi.spyOn(h.env.store, 'refreshDashboard')
  await click(byText('今すぐ更新'))
  expect(refresh).toHaveBeenCalledTimes(1)
  await refresh.mock.results[0]?.value
  await vi.waitFor(() => expect(h.env.nav.current()).toBe('today'))
  await vi.waitFor(() => expect(h.local.data[briefKey]).toContain('やること'))
  expect(h.local.data[versionKey]).toBe('1')
})

import { SETTINGS_STORAGE_KEY } from '../src/config'

it('checks persisted settings inside the lock before manual revocation', async () => {
  const h = await setup()
  await click(byText('表示内容を確認して許可'))
  await vi.waitFor(() => expect(top().textContent).toContain('オン'))
  const grant = await h.db.dashboard.get('current')
  if (!grant) throw Error()
  const lock = vi.spyOn(navigator.locks, 'request')
  lock.mockImplementationOnce(async (_name, work) => {
    h.kv.data[SETTINGS_STORAGE_KEY] = JSON.stringify({ ...h.store.get().settings, debugLog: true })
    return (work as () => Promise<void>)()
  })
  await expect(h.env.store.disableDashboard(grant.generation, 'active')).rejects.toThrow()
  expect(lock).toHaveBeenCalled()
  expect(await h.db.dashboard.get('current')).toEqual(grant)
  expect(h.local.data[briefKey]).toContain('やること')
})

it('retries pending native cleanup once on foreground return', async () => {
  const h = await setup()
  const stop = h.env.store.observeDashboard(h.controller, vi.fn())
  try {
    window.dispatchEvent(new Event('pagehide'))
    h.local.data[briefKey] = '残留'
    await h.db.dashboard.put({ id: 'current', state: 'pending', generation: crypto.randomUUID() })
    window.dispatchEvent(new Event('pageshow'))
    await vi.waitFor(() => expect(h.local.data[briefKey]).toBe(''))
    await vi.waitFor(async () => expect((await h.db.dashboard.get('current'))?.state).toBe('off'))
  } finally {
    stop?.()
  }
})
it('manual cleanup cannot revoke a publication that has just committed', async () => {
  const h = await setup()
  const generation = crypto.randomUUID()
  await h.db.dashboard.put({ id: 'current', state: 'pending', generation })
  await vi.waitFor(() => expect(top().textContent).toContain('消去待ち'))
  vi.spyOn(navigator.locks, 'request').mockImplementationOnce(async (_name, work) => {
    await h.db.dashboard.put({ id: 'current', state: 'active', origin: site, generation, tasks: true, recap: false })
    h.local.data[briefKey] = '更新済み'
    return (work as () => Promise<void>)()
  })
  const disable = vi.spyOn(h.env.store, 'disableDashboard')
  await click(byText('消去を再試行'))
  expect(disable).toHaveBeenCalledTimes(1)
  await expect(disable.mock.results[0]?.value).rejects.toThrow()
  expect((await h.db.dashboard.get('current'))?.state).toBe('active')
  expect(h.local.data[briefKey]).toBe('更新済み')
})

it('requires separate consent for local start time alone', async () => {
  const agenda = new Agenda()
  vi.spyOn(agenda, 'generation', 'get').mockReturnValue('1-2-3-4')
  vi.spyOn(agenda, 'bind').mockReturnValue(() => {})
  const read = vi.spyOn(agenda, 'dashboardStart').mockReturnValue(+new Date(2027, 0, 1, 17, 31))
  const h = await setup(agenda)
  const toggle = byText('次の予定の時刻', 'ion-toggle')
  expect(toggle.hasAttribute('checked')).toBe(false)
  await ion(toggle, 'ionChange', { checked: true })
  h.overlays.confirmAnswers.push(false)
  await click(byText('表示内容を確認して許可'))
  expect(read).not.toHaveBeenCalled()
  expect(h.overlays.confirmMessages.at(-1)).toContain('翌日')
  await click(byText('表示内容を確認して許可'))
  await vi.waitFor(() => expect(top().textContent).toContain('オン'))
  expect(h.local.data[briefKey]?.split('\n').slice(1)).toEqual(['次の予定 17:31'])
  expect(await h.db.dashboard.get('current')).toMatchObject({ calendar: '1-2-3-4', tasks: false, recap: false })
})
