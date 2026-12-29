// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { loadSettings, newResetId, saveSettings } from '../src/config'
import { OBSIDIAN_ORIGINS } from '../src/providers'
import { $, byText, click, configured, harness, input, ion, settle, top } from './helpers/ui'

const origin = 'https://dav.example.org'
const hosts = OBSIDIAN_ORIGINS as Set<string>
const password = 'g2obs_' + 'x'.repeat(43)
const obsidian = { origin, apiKey: password, revision: crypto.randomUUID() }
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
  expect(top().textContent).not.toContain('Obsidian Local REST API')
})
it.each([
  'confirm',
  'interrupted',
  'unchecked',
  'denied',
  'overwritten',
  'changed',
  'external',
  'covered',
  'cancel',
  'double',
  'badPassword',
  'offline',
] as const)('checks Obsidian Local REST API settings %s', async (kind) => {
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
    return new Response(null, { status: 204 })
  })
  vi.stubGlobal('fetch', network)
  await click(button('Obsidian専用の接続設定'))
  expect(top().textContent).toContain('プラグインのAPIキーは入力しない')
  expect(top().textContent).toContain(origin + '/vault/G2/')
  const name = top().textContent?.match(/check-[a-f0-9-]+\.md/)?.[0]
  expect(name).toBeTruthy()
  expect($('[data-obs=password]').getAttribute('type')).toBe('password')
  await input($('[data-obs=password]'), kind === 'badPassword' ? 'bad' : password)
  if (kind !== 'unchecked') await ion($('[data-obs=confirm]'), 'ionChange', { checked: true })
  const submit = button('Obsidian接続を確認して保存')
  await click(submit)
  if (kind === 'double') await click(submit)
  if (kind === 'changed') await h.store.update((s) => ({ ...s, lensOff: !s.lensOff }))
  if (kind === 'external') {
    expect(network).toHaveBeenCalledTimes(1)
    await saveSettings(h.kv, { ...(await loadSettings(h.kv)), privateMode: true })
  }
  if (kind === 'covered') top().dispatchEvent(new Event('ionViewWillLeave'))
  if (kind === 'cancel') await click(button('キャンセル'))
  resume()
  await settle()
  expect(top().textContent).not.toContain(password)
  if (kind === 'external') {
    expect(network).toHaveBeenCalledTimes(1)
    expect(await loadSettings(h.kv)).toMatchObject({ privateMode: true, obsidian: null })
  }
  if (kind === 'confirm' || kind === 'double' || kind === 'interrupted') {
    await vi.waitFor(() => button('Obsidian専用の接続を解除する'))
    expect((await loadSettings(h.kv)).obsidian).toMatchObject({ origin, apiKey: password })
    expect(top().textContent).toContain(name)
    expect(network).toHaveBeenCalledTimes(3)
    for (const [url] of network.mock.calls) expect(url).toBe(origin + '/vault/G2/' + name)
  } else {
    expect((await loadSettings(h.kv)).obsidian).toBeNull()
    if (kind === 'unchecked' || kind === 'badPassword') expect(network).not.toHaveBeenCalled()
    if (kind === 'denied' || kind === 'overwritten' || kind === 'offline') {
      if (kind !== 'denied') expect(top().textContent).toContain(name)
      expect(button('Obsidian接続を確認して保存').hasAttribute('disabled')).toBe(true)
    }
    if (kind === 'changed' || kind === 'covered' || kind === 'cancel') {
      expect(network).toHaveBeenCalledTimes(1)
      expect(network.mock.calls[0]![1].signal?.aborted).toBe(true)
    }
  }
})
it.each([true, false])('disconnects from a removed host offline, private %s', async (privateMode) => {
  hosts.clear()
  const h = await open(configured({ obsidian, privateMode }))
  const network = vi.fn()
  vi.stubGlobal('fetch', network)
  await click(button('Obsidian専用の接続を解除する'))
  await click(button('Obsidian専用の接続を解除'))
  expect((await loadSettings(h.kv)).obsidian).toBeNull()
  expect(network).not.toHaveBeenCalled()
})

import { WEBDAV_ORIGINS } from '../src/providers'

it.each([true, false])('refuses a credential for the adjacent service, dav %s', async (dav) => {
  const peers = WEBDAV_ORIGINS as Set<string>
  peers.add('https://other.example.org')
  try {
    const network = vi.fn()
    vi.stubGlobal('fetch', network)
    const h = await open()
    await click(button('WebDAVの接続設定'))
    await click(button('Obsidian専用の接続設定'))
    const prefix = dav ? 'data-dav' : 'data-obs'
    await input($('[' + prefix + '=password]'), dav ? password : 'g2dav_' + 'z'.repeat(43))
    await ion($('[' + prefix + '=confirm]'), 'ionChange', { checked: true })
    await click(button(dav ? '接続を確認して保存' : 'Obsidian接続を確認して保存'))
    await settle()
    expect(network).not.toHaveBeenCalled()
    expect((await loadSettings(h.kv)).obsidian).toBeNull()
    expect((await loadSettings(h.kv)).webdav).toBeNull()
  } finally {
    peers.clear()
  }
})

it.each([true, false])('removes just one offline connection, dav %s', async (dav) => {
  const network = vi.fn()
  vi.stubGlobal('fetch', network)
  const webdav = {
    origin: 'https://other.example.org',
    apiKey: 'g2dav_' + 'z'.repeat(43),
    revision: crypto.randomUUID(),
  }
  const h = await open(configured({ webdav, obsidian }))
  const label = dav ? 'WebDAV' : 'Obsidian専用'
  await click(button(label + 'の接続を解除する'))
  await click(button(label + 'の接続を解除'))
  await vi.waitFor(async () =>
    expect(await loadSettings(h.kv)).toMatchObject({ webdav: dav ? null : webdav, obsidian: dav ? obsidian : null }),
  )
  expect(network).not.toHaveBeenCalled()
})
it('hides both setup controls if origins overlap', async () => {
  const peers = WEBDAV_ORIGINS as Set<string>
  peers.add(origin)
  try {
    await open()
    expect(top().textContent).not.toContain('WebDAVの接続設定')
    expect(top().textContent).not.toContain('Obsidian専用の接続設定')
  } finally {
    peers.clear()
  }
})

it('keeps newer settings on disconnect', async () => {
  const h = await open(configured({ obsidian }))
  await click(button('Obsidian専用の接続を解除する'))
  await saveSettings(h.kv, { ...(await loadSettings(h.kv)), privateMode: true })
  await click(button('Obsidian専用の接続を解除'))
  await vi.waitFor(() => expect(top().textContent).toContain('接続設定を更新できませんでした'))
  expect(await loadSettings(h.kv)).toMatchObject({ privateMode: true, obsidian })
})
it('explains a masked gateway without printing the host', async () => {
  hosts.clear()
  const host = 'https://obsidian-gateway-for-private-notes.example.org'
  hosts.add(host)
  await open()
  expect(top().textContent).toContain('短いホスト名')
  expect(top().textContent).not.toContain(host)
  expect(top().textContent).not.toContain('Obsidian専用の接続設定')
})

it('disconnects after interrupted consent without restoring it', async () => {
  const memoryConsent = newResetId()
  const h = await open(configured({ obsidian, memoryConsent }))
  expect((await loadSettings(h.kv)).memoryConsent).toBe(memoryConsent)
  expect(h.store.get().settings.memoryConsent).toBeUndefined()
  await click(button('Obsidian専用の接続を解除する'))
  await click(button('Obsidian専用の接続を解除'))
  await vi.waitFor(async () => expect((await loadSettings(h.kv)).obsidian).toBeNull())
  expect((await loadSettings(h.kv)).memoryConsent).toBeUndefined()
  expect(await h.store.vaultSettingsCurrent(h.store.get().settings)).toBe(true)
})

it('detects an external consent change even if it matches the normalized state', async () => {
  const h = await open(configured({ obsidian, memoryConsent: newResetId() }))
  const normalized = h.store.get().settings
  expect(normalized.memoryConsent).toBeUndefined()
  expect(await h.store.vaultSettingsCurrent(normalized)).toBe(true)
  await saveSettings(h.kv, normalized)
  expect(await h.store.vaultSettingsCurrent(normalized)).toBe(false)
})
