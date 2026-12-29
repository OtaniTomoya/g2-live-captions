// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { redact, withoutKeys } from '../src/config'
import { $, byText, click, harness, ion, top } from './helpers/ui'

const key = 'ck_live_' + 'z'.repeat(32)
const account = { id: 'acct_demo', display_name: 'テスト受信箱', status: 'connected', network: 'email' }
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
async function setup() {
  const h = await harness()
  h.env.nav.selectTab('settings')
  await vi.waitFor(() => expect($('[data-testid="nav-chesly"]')).toBeTruthy())
  await click($('[data-testid="nav-chesly"]'))
  await click(byText('接続を設定'))
  const fetch = vi.fn(async (url: string) =>
    Response.json(
      url.endsWith('/me') ? { user: { id: 'usr_demo' }, key: { id: 'key_a', scope: 'full' } } : { accounts: [account] },
    ),
  )
  vi.stubGlobal('fetch', fetch)
  await ion($('ion-input[label="Chesly API キー"]'), 'ionInput', { value: key })
  await click(byText('権限と受信箱を確認'))
  await vi.waitFor(() => expect(top().textContent).toContain('テスト受信箱'))
  expect(h.store.get().settings.chesly).toBeNull()
  expect(top().textContent).not.toContain(key)
  expect(top().textContent).toContain('フルアクセス')
  return { h, fetch }
}
it('saves only after a second identity check and allows offline unlink', async () => {
  const { h, fetch } = await setup()
  await click(byText('再確認して保存'))
  await vi.waitFor(() => expect(h.store.get().settings.chesly?.apiKey).toBe(key))
  const s = h.store.get().settings
  expect(withoutKeys(s).chesly).toBeNull()
  expect(redact(key, s)).not.toContain(key)
  expect(JSON.stringify(h.kv.data)).not.toContain(account.display_name)
  expect(fetch).toHaveBeenCalledTimes(4)
  await click(byText('接続を再確認'))
  await click(byText('権限と受信箱を確認'))
  await vi.waitFor(() => expect(top().textContent).toContain('テスト受信箱'))
  await click(byText('閉じる'))
  await click(byText('連携を解除'))
  await click(byText('解除する'))
  await vi.waitFor(() => expect(h.store.get().settings.chesly).toBeNull())
  expect(fetch).toHaveBeenCalledTimes(6)
})
it('drops the preview on background', async () => {
  const { h, fetch } = await setup()
  window.dispatchEvent(new Event('pagehide'))
  await vi.waitFor(() => expect(top().textContent).not.toContain(account.display_name))
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(h.store.get().settings.chesly).toBeNull()
})
it('refuses an account list changed during confirmation', async () => {
  const { h, fetch } = await setup()
  fetch
    .mockImplementationOnce(async () =>
      Response.json({ user: { id: 'usr_demo' }, key: { id: 'key_a', scope: 'full' } }),
    )
    .mockImplementationOnce(async () => Response.json({ accounts: [] }))
  await click(byText('再確認して保存'))
  await vi.waitFor(() => expect(top().textContent).toContain('変わりました'))
  expect(h.store.get().settings.chesly).toBeNull()
})

import { createSnapshot } from '../src/backup-snapshot'
import { containsIntegrationKey, loadSettings, saveSettings } from '../src/config'

it('excludes the connection and discovery labels from backup and masks the key after unlink', async () => {
  const { h } = await setup()
  await click(byText('再確認して保存'))
  await vi.waitFor(() => expect(h.store.get().settings.chesly?.apiKey).toBe(key))
  const s = await loadSettings(h.kv)
  expect(containsIntegrationKey(key, s)).toBe(true)
  const { bytes } = await createSnapshot(h.db, s, () => true, new AbortController().signal)
  const text = new TextDecoder().decode(bytes)
  for (const value of [key, 'usr_demo', 'key_a', account.id, account.display_name, s.chesly!.revision])
    expect(text).not.toContain(value)
  expect(redact('key=' + key, { ...s, chesly: null })).toBe('key=***')
})
it('does not overwrite another view changing privacy during preview', async () => {
  const { h, fetch } = await setup()
  await saveSettings(h.kv, { ...h.store.get().settings, privateMode: true })
  await click(byText('再確認して保存'))
  await vi.waitFor(() => expect(top().textContent).not.toContain(account.display_name))
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(await loadSettings(h.kv)).toMatchObject({ privateMode: true, chesly: null })
})
it('refuses late confirmation after the editor expires', async () => {
  const { h, fetch } = await setup()
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 300001)
  await click(byText('再確認して保存'))
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(h.store.get().settings.chesly).toBeNull()
  expect(top().textContent).not.toContain(account.display_name)
})
it.each(['all', 'privacy'] as const)('blocks cross-view pending %s before a second discovery', async (scope) => {
  const { h, fetch } = await setup()
  await h.db.deletion.put({ scope, id: 'other' })
  await click(byText('再確認して保存'))
  await vi.waitFor(() => expect(top().textContent).not.toContain(account.display_name))
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(h.store.get().settings.chesly).toBeNull()
})
it('accepts a key identifier with a key_ prefix through storage', async () => {
  const { h, fetch } = await setup()
  await click(byText('閉じる'))
  await click(byText('接続を設定'))
  fetch.mockImplementation(async (url) =>
    Response.json(
      url.endsWith('/me')
        ? { user: { id: 'usr_demo' }, key: { id: 'key_12345678', scope: 'read' } }
        : { accounts: [account] },
    ),
  )
  await ion($('ion-input[label="Chesly API キー"]'), 'ionInput', { value: key })
  await click(byText('権限と受信箱を確認'))
  await vi.waitFor(() => expect(top().textContent).toContain(account.display_name))
  await click(byText('再確認して保存'))
  await vi.waitFor(() => expect(h.store.get().settings.chesly?.owner.key).toBe('key_12345678'))
  expect((await loadSettings(h.kv)).chesly?.owner.key).toBe('key_12345678')
})

import { configured } from './helpers/ui'

it.each(['privacy', 'all'] as const)('permits only local privacy unlink with pending %s', async (scope) => {
  const connection = {
    apiKey: key,
    owner: { user: 'usr_demo', key: 'key_a', scope: 'read' as const },
    revision: crypto.randomUUID(),
  }
  const h = await harness(configured({ privateMode: true, chesly: connection }))
  await h.db.deletion.put({ scope, id: 'other' })
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  h.env.nav.selectTab('settings')
  await vi.waitFor(() => expect($('[data-testid="nav-chesly"]')).toBeTruthy())
  await click($('[data-testid="nav-chesly"]'))
  await click(byText('連携を解除'))
  await click(byText('解除する'))
  if (scope === 'privacy') await vi.waitFor(() => expect(h.store.get().settings.chesly).toBeNull())
  else await vi.waitFor(() => expect(top().textContent).toContain('保存に失敗'))
  expect((await loadSettings(h.kv)).chesly).toEqual(scope === 'privacy' ? null : connection)
  expect((await h.db.deletion.get(scope))?.id).toBe('other')
  expect(fetch).not.toHaveBeenCalled()
})
