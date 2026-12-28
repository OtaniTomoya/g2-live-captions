// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { beforeEach, expect, it, vi } from 'vitest'
import { containsStoredKey, loadSettings, redact, withoutKeys } from '../src/config'
import { KARAKEEP_ORIGINS } from '../src/providers'
import { $, byText, click, harness, input, settle, top } from './helpers/ui'

const site = 'https://keeper.invalid'
const token = 'synthetic-bookmark-token'
const request = vi.fn()
beforeEach(() => {
  const hosts = KARAKEEP_ORIGINS as Set<string>
  const saved = [...hosts]
  hosts.clear()
  hosts.add(site)
  vi.stubGlobal('origin', 'https://app.invalid')
  vi.stubGlobal('fetch', request.mockReset())
  return () => {
    hosts.clear()
    for (const host of saved) hosts.add(host)
    vi.unstubAllGlobals()
  }
})
it.each(['raindrop', 'karakeep'] as const)(
  'stores and removes %s without sending or exposing secrets',
  async (service) => {
    const { env, kv, overlays } = await harness()
    env.nav.selectTab('settings')
    await settle()
    const name = service === 'raindrop' ? 'Raindrop' : 'Karakeep'
    const label = service === 'raindrop' ? 'Raindropのテストトークン' : 'KarakeepのAPIキー'
    const open = () => click(byText(name + 'の接続設定', 'ion-button'))
    await open()
    await input($('ion-input[label="' + label + '"]'), token)
    overlays.confirmAnswers.push(false, true, true)
    await click(byText('接続設定を保存', 'ion-button'))
    expect(env.store.get().settings.bookmarks[service]).toBeNull()
    await click(byText('接続設定を保存', 'ion-button'))
    await vi.waitFor(() => expect(env.store.get().settings.bookmarks[service]?.apiKey).toBe(token))
    const saved = await loadSettings(kv)
    expect(saved.bookmarks[service]?.origin).toBe(service === 'raindrop' ? 'https://api.raindrop.io' : site)
    expect(containsStoredKey(token, saved)).toBe(true)
    expect(redact(token, saved)).toBe('***')
    expect(JSON.stringify(withoutKeys(saved))).not.toContain(token)
    expect(top().textContent).not.toContain(token)
    expect(overlays.confirmMessages.join('')).not.toContain(token)
    await env.store.update((s) => ({ ...s, privateMode: true }))
    await settle()
    await open()
    await click(byText('接続設定を削除', 'ion-button'))
    await vi.waitFor(() => expect(env.store.get().settings.bookmarks[service]).toBeNull())
    expect(request).not.toHaveBeenCalled()
  },
)
