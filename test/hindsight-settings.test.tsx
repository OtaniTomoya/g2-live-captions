// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { beforeEach, expect, it, vi } from 'vitest'
import { containsStoredKey, loadSettings, withoutKeys } from '../src/config'
import { HINDSIGHT_ORIGINS } from '../src/providers'
import { Page } from '../src/ui/common'
import { HindsightSettings } from '../src/ui/hindsight-settings'
import { $, byText, click, harness, input, settle, top } from './helpers/ui'

const site = 'https://memory.invalid'
const key = 'hsk_' + 'abcd'.repeat(8)
const request = vi.fn()
beforeEach(() => {
  const hosts = HINDSIGHT_ORIGINS as Set<string>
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
async function open() {
  const h = await harness()
  h.env.nav.selectTab('settings')
  await settle()
  h.env.nav.push(
    <Page title="連携">
      <HindsightSettings />
    </Page>,
  )
  await settle()
  await click(byText('Hindsightの接続設定', 'ion-button'))
  return h
}
async function fill(bank = '会話') {
  await input($('ion-input[label="バンク名"]'), bank)
  await input($('ion-input[label="Hindsight専用APIキー"]'), key)
  await click(byText('接続設定を保存', 'ion-button'))
}
it('validates, confirms and rotates local credentials without sending', async () => {
  const { env, kv, overlays } = await open()
  await fill()
  expect(top().textContent).toContain('確認してください')
  expect(overlays.confirmMessages).toHaveLength(0)
  overlays.confirmAnswers.push(false, true, true, true)
  await fill('demo')
  expect(env.store.get().settings.hindsight).toBeNull()
  await fill('demo')
  await vi.waitFor(() => expect(env.store.get().settings.hindsight?.bank).toBe('demo'))
  const saved = await loadSettings(kv)
  expect(saved.hindsight).toMatchObject({ origin: site, apiKey: key, bank: 'demo' })
  expect(containsStoredKey(key, saved)).toBe(true)
  expect(withoutKeys(saved).hindsight).toBeNull()
  expect(top().textContent).not.toContain(key)
  expect(overlays.confirmMessages.join('')).not.toContain(key)
  await click(byText('Hindsightの接続設定', 'ion-button'))
  await fill('demo')
  await vi.waitFor(() => expect(env.store.get().settings.hindsight?.revision).not.toBe(saved.hindsight?.revision))
  expect(request).not.toHaveBeenCalled()
  await env.store.update((s) => ({ ...s, privateMode: true }))
  await settle()
  await click(byText('Hindsightの接続設定', 'ion-button'))
  expect(top().querySelector('ion-input')).toBeNull()
  await click(byText('接続設定を削除', 'ion-button'))
  await vi.waitFor(() => expect(env.store.get().settings.hindsight).toBeNull())
  expect((await loadSettings(kv)).hindsight).toBeNull()
})
it.each(['background', 'settings', 'page'])('discards late confirmations after %s', async (reason) => {
  const { env, overlays } = await open()
  let resume!: (ok: boolean) => void
  const pending = new Promise<boolean>((r) => {
    resume = r
  })
  vi.spyOn(overlays, 'confirm').mockReturnValueOnce(pending)
  await fill('demo')
  expect(overlays.confirm).toHaveBeenCalledOnce()
  if (reason === 'page') top().dispatchEvent(new Event('ionViewWillLeave'))
  if (reason === 'settings') await env.store.update((s) => ({ ...s, appearance: 'dark' }))
  if (reason === 'background') window.dispatchEvent(new Event('pagehide'))
  await settle()
  resume(true)
  await settle()
  expect(top().querySelector('ion-input')).toBeNull()
  expect(env.store.get().settings.hindsight).toBeNull()
})
it('permits forgetting an older build without exposing or reusing its credentials', async () => {
  const { env } = await open()
  const old = { origin: 'https://older.invalid', apiKey: key, bank: 'previous', revision: crypto.randomUUID() }
  await env.store.update((s) => ({ ...s, hindsight: old }))
  await settle()
  expect(top().textContent).toContain('以前の接続先')
  await click(byText('Hindsightの接続設定', 'ion-button'))
  expect(($('ion-input[label="Hindsight専用APIキー"]') as HTMLIonInputElement).value).toBeFalsy()
  await click(byText('接続設定を削除', 'ion-button'))
  await vi.waitFor(() => expect(env.store.get().settings.hindsight).toBeNull())
  expect(request).not.toHaveBeenCalled()
})
