// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { projectPreferences } from '../src/backup-preferences'
import {
  containsStoredKey,
  credentialFor,
  loadSettings,
  newResetId,
  redact,
  saveSettings,
  withoutKeys,
} from '../src/config'
import { WEBDAV_ORIGINS } from '../src/providers'
import { $, byText, click, configured, harness, input, ion, memStore, settle, top } from './helpers/ui'

const origin = 'https://dav.example.org'
const hosts = WEBDAV_ORIGINS as Set<string>
const password = 'g2dav_' + 'x'.repeat(43)
const webdav = { origin, apiKey: password, revision: crypto.randomUUID() }
const button = (s: string) => byText(s, 'ion-button')
beforeEach(() => {
  hosts.add(origin)
  vi.stubGlobal('origin', 'https://app.example.org')
})
afterEach(() => {
  hosts.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
async function open(settings = configured()) {
  const h = await harness(settings)
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-vault"]'))
  return h
}
it.each(['default', 'private'] as const)('hides connection setup for %s', async (kind) => {
  if (kind === 'default') hosts.clear()
  await open(configured({ privateMode: kind === 'private' }))
  expect(top().textContent).not.toContain('WebDAV')
})
it.each([
  'confirm',
  'interrupted',
  'unchecked',
  'denied',
  'overwritten',
  'changed',
  'covered',
  'cancel',
  'double',
  'badPassword',
  'offline',
] as const)('checks WebDAV settings %s', async (kind) => {
  const h = await open(kind === 'interrupted' ? configured({ memoryConsent: newResetId() }) : configured())
  let resume!: () => void
  const waiting = new Promise<void>((r) => {
    resume = r
  })
  let data: BodyInit | undefined | null
  const network = vi.fn(async (_url: string, init: RequestInit) => {
    if (kind === 'offline') throw Error(password)
    if (kind === 'denied') return new Response(password, { status: 403 })
    if (init.method === 'GET') return new Response(data)
    if (data) return new Response(null, { status: kind === 'overwritten' ? 204 : 412 })
    data = init.body
    await waiting
    return new Response(null, { status: 201 })
  })
  vi.stubGlobal('fetch', network)
  await click(button('WebDAVの接続設定'))
  expect(top().textContent).toContain(origin + '/vault/')
  const name = top().textContent?.match(/check-[a-f0-9-]+\.md/)?.[0]
  expect(name).toBeTruthy()
  expect($('[data-dav=password]').getAttribute('type')).toBe('password')
  await input($('[data-dav=password]'), kind === 'badPassword' ? 'bad' : password)
  if (kind !== 'unchecked') await ion($('[data-dav=confirm]'), 'ionChange', { checked: true })
  const submit = button('接続を確認して保存')
  await click(submit)
  if (kind === 'double') await click(submit)
  if (kind === 'changed') await h.store.update((s) => ({ ...s, lensOff: !s.lensOff }))
  if (kind === 'covered') top().dispatchEvent(new Event('ionViewWillLeave'))
  if (kind === 'cancel') await click(button('キャンセル'))
  resume()
  await settle()
  expect(top().textContent).not.toContain(password)
  if (kind === 'confirm' || kind === 'double' || kind === 'interrupted') {
    await vi.waitFor(() => button('WebDAVの接続を解除する'))
    expect((await loadSettings(h.kv)).webdav).toMatchObject({ origin, apiKey: password })
    expect(top().textContent).toContain(name)
    expect(network).toHaveBeenCalledTimes(3)
    for (const [url] of network.mock.calls) expect(url).toBe(origin + '/vault/' + name)
  } else {
    expect((await loadSettings(h.kv)).webdav).toBeNull()
    if (kind === 'unchecked' || kind === 'badPassword') expect(network).not.toHaveBeenCalled()
    if (kind === 'denied' || kind === 'overwritten' || kind === 'offline') {
      if (kind !== 'denied') expect(top().textContent).toContain(name)
      expect(button('接続を確認して保存').hasAttribute('disabled')).toBe(true)
    }
    if (kind === 'changed' || kind === 'covered' || kind === 'cancel') {
      expect(network).toHaveBeenCalledTimes(1)
      expect(network.mock.calls[0]![1].signal?.aborted).toBe(true)
    }
  }
})
it.each([true, false])('disconnects from a removed host offline, private %s', async (privateMode) => {
  hosts.clear()
  const h = await open(configured({ webdav, privateMode }))
  const network = vi.fn()
  vi.stubGlobal('fetch', network)
  await click(button('WebDAVの接続を解除する'))
  await click(button('WebDAVの接続を解除'))
  expect((await loadSettings(h.kv)).webdav).toBeNull()
  expect(network).not.toHaveBeenCalled()
})
it('keeps connection and credentials out of exports and other providers', async () => {
  const settings = configured({ webdav })
  const kv = memStore()
  await saveSettings(kv, settings)
  expect((await loadSettings(kv)).webdav).toEqual(webdav)
  for (const item of [password, btoa('g2:' + password)]) {
    expect(credentialFor({ ...settings.llmProviders[0]!.endpoint, apiKey: item })).toBeNull()
    expect(containsStoredKey(item, settings)).toBe(true)
    expect(redact(item, settings)).toBe('***')
  }
  const serialized = JSON.stringify([withoutKeys(settings), projectPreferences(settings, [])])
  for (const value of [password, origin, webdav.revision]) expect(serialized).not.toContain(value)
  expect(credentialFor({ ...settings.llmProviders[0]!.endpoint, apiKey: password })).toBeNull()
  const other = { ...settings, search: { ...settings.search, tavily: { ...settings.search.tavily, apiKey: password } } }
  await expect(saveSettings(kv, other)).rejects.toThrow()
})

it('disconnects after interrupted consent without restoring it', async () => {
  const memoryConsent = newResetId()
  const h = await open(configured({ webdav, memoryConsent }))
  expect((await loadSettings(h.kv)).memoryConsent).toBe(memoryConsent)
  expect(h.store.get().settings.memoryConsent).toBeUndefined()
  await click(button('WebDAVの接続を解除する'))
  await click(button('WebDAVの接続を解除'))
  await vi.waitFor(async () => expect((await loadSettings(h.kv)).webdav).toBeNull())
  expect((await loadSettings(h.kv)).memoryConsent).toBeUndefined()
  expect(await h.store.vaultSettingsCurrent(h.store.get().settings)).toBe(true)
})
