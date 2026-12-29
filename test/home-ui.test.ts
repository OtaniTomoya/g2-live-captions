// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { HOME_ASSISTANT_ORIGINS } from '../src/providers'
import { $, byText, click, harness, ion, top } from './helpers/ui'

const origins = HOME_ASSISTANT_ORIGINS as Set<string>
const site = 'https://home.example.invalid'
const token = [
  btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })),
  btoa(JSON.stringify({ iss: '0'.repeat(32), iat: 1700000000, exp: 2000000000 })).replace(/=/g, ''),
  'A'.repeat(43),
].join('.')
afterEach(() => {
  origins.delete(site)
  vi.unstubAllGlobals()
})
async function setup() {
  vi.stubGlobal('origin', 'https://app.example.invalid')
  origins.add(site)
  const h = await harness()
  h.env.nav.selectTab('settings')
  await vi.waitFor(() => expect($('[data-testid="nav-ha"]')).toBeTruthy())
  await click($('[data-testid="nav-ha"]'))
  await click(byText('機器を追加'))
  for (const [label, value] of [
    ['サーバーのアドレス', site],
    ['長期アクセストークン', token],
    ['エンティティID', 'light.desk'],
    ['機器名', '机の照明'],
  ]) {
    await ion($('ion-input[label="' + label + '"]'), 'ionInput', { value })
  }
  return h
}
it('adds only the reviewed entity disabled and permits offline removal', async () => {
  const h = await setup()
  const get = vi.fn(async () => Response.json({ entity_id: 'light.desk', state: 'off', attributes: {} }))
  vi.stubGlobal('fetch', get)
  await click(byText('接続を確認して登録'))
  await vi.waitFor(() => expect(h.store.get().settings.home?.devices[0]?.enabled).toBe(false))
  expect(top().textContent).not.toContain(token)
  await click(byText('この機器を許可'))
  await click(byText('利用を許可する'))
  await vi.waitFor(() => expect(h.store.get().settings.home?.devices[0]?.enabled).toBe(true))
  origins.delete(site)
  await click(byText('連携を解除'))
  await click(byText('解除する'))
  await vi.waitFor(() => expect(h.store.get().settings.home).toBeNull())
  expect(get).toHaveBeenCalledTimes(1)
})
it('discards probe after leaving', async () => {
  const h = await setup()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      window.dispatchEvent(new Event('pagehide'))
      return Response.json({ entity_id: 'light.desk', state: 'on', attributes: {} })
    }),
  )
  await click(byText('接続を確認して登録'))
  expect(h.store.get().settings.home).toBeNull()
  expect(top().querySelector('ion-input[type=password]')).toBeNull()
})

import { loadSettings, saveSettings } from '../src/config'

it('does not restore a disconnected account through an unrelated edit', async () => {
  const h = await setup()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ entity_id: 'light.desk', state: 'off', attributes: {} })),
  )
  await click(byText('接続を確認して登録'))
  await vi.waitFor(() => expect(h.store.get().settings.home).toBeTruthy())
  await saveSettings(h.kv, { ...h.store.get().settings, home: null })
  await expect(h.store.update((s) => ({ ...s, debugLog: true }))).rejects.toThrow()
  expect((await loadSettings(h.kv)).home).toBeNull()
})
it('shows only the checked state until the page is hidden', async () => {
  const h = await setup()
  const request = vi.fn(async () =>
    Response.json({ entity_id: 'light.desk', state: 'off', attributes: { friendly_name: 'not public' } }),
  )
  vi.stubGlobal('fetch', request)
  await click(byText('接続を確認して登録'))
  await vi.waitFor(() => expect(h.store.get().settings.home).toBeTruthy())
  expect(top().textContent).not.toContain('状態を確認')
  await click(byText('この機器を許可'))
  await click(byText('利用を許可する'))
  await vi.waitFor(() => expect(top().textContent).toContain('状態を確認'))
  await click(byText('状態を確認'))
  await vi.waitFor(() => expect(top().textContent).toContain('取得時の状態はオフ'))
  expect(top().textContent).not.toContain('not public')
  window.dispatchEvent(new Event('pagehide'))
  await vi.waitFor(() => expect(top().textContent).not.toContain('取得時の状態'))
  expect(request).toHaveBeenCalledTimes(2)
})
it.each(['final-read', 'bridge'] as const)('cancels enabling during %s', async (point) => {
  const h = await setup()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ entity_id: 'light.desk', state: 'off', attributes: {} })),
  )
  await click(byText('接続を確認して登録'))
  await vi.waitFor(() => expect(h.store.get().settings.home).toBeTruthy())
  await click(byText('この機器を許可'))
  const { get, set } = h.kv
  let reads = 0
  let interrupted = false
  function hide() {
    interrupted = true
    window.dispatchEvent(new Event('pagehide'))
  }
  h.kv.get = async (key) => {
    const value = await get(key)
    if (point === 'final-read' && ++reads === 3) hide()
    return value
  }
  h.kv.set = async (key, value, options) => {
    if (!interrupted && point === 'bridge') hide()
    if (options?.stillPending && !(await options.stillPending())) return false
    return set(key, value)
  }
  await click(byText('利用を許可する'))
  await vi.waitFor(() => expect(interrupted).toBe(true))
  await h.store.update((s) => s)
  expect((await loadSettings(h.kv)).home?.devices[0]?.enabled).toBe(false)
})
