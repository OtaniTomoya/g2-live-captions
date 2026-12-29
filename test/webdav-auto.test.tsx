// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { saveSettings } from '../src/config'

import { WEBDAV_ORIGINS } from '../src/providers'
import { $, byText, click, configured, harness, ion, settle, top } from './helpers/ui'

const origin = 'https://dav.example.org'
const hosts = WEBDAV_ORIGINS as Set<string>
const token = 'g2dav_' + 'x'.repeat(43)
const webdav = { origin, apiKey: token, revision: crypto.randomUUID() }
beforeEach(() => {
  hosts.add(origin)
  vi.stubGlobal('origin', 'https://app.example.org')
})
afterEach(() => {
  hosts.delete(origin)
})
const button = (s: string) => byText(s, 'ion-button')
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
it.each(['approve', 'covered', 'cancel', 'unchecked', 'changed', 'stale', 'disconnect', 'duplicate'] as const)(
  'WebDAV automatic control %s',
  async (kind) => {
    const { store, db, env, kv } = await harness(configured({ webdav }))
    const mode = store.get().modes.find((m) => !m.noSave)!
    await store.saveMode({ ...mode, vaultAuto: { mode: mode.id, consent: crypto.randomUUID() } })
    if (kind === 'duplicate') {
      const other = store.get().modes.find((m) => m.id !== mode.id)!
      await store.saveMode({ ...other, name: mode.name })
    }
    const network = vi.fn()
    vi.stubGlobal('fetch', network)
    env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-vault"]'))
    if (kind === 'duplicate') {
      await vi.waitFor(() => expect(top().textContent).toContain('区別できません'))
      expect(top().textContent).not.toContain('WebDAV自動送信の確認へ')
      return
    }
    await vi.waitFor(() => button('WebDAV自動送信の確認へ'))
    await click(button('WebDAV自動送信の確認へ'))
    const submit = button('WebDAV自動送信を許可')
    expect(submit.hasAttribute('disabled')).toBe(true)
    expect(top().textContent).toContain('共有状態は検知')
    if (kind === 'stale') await saveSettings(kv, { ...store.get().settings, webdav: null })
    expect(top().textContent).toContain(mode.name)
    expect(top().textContent).toContain(origin + '/vault/')
    if (kind !== 'unchecked') await ion($('[data-dav=automatic]'), 'ionChange', { checked: true })
    if (kind === 'covered') top().dispatchEvent(new Event('ionViewWillLeave'))
    if (kind === 'changed') await store.update((s) => ({ ...s, webdav: null }))
    if (kind === 'cancel') await click(button('キャンセル'))
    await click(submit)
    if (kind === 'approve' || kind === 'disconnect') {
      await vi.waitFor(() => button('WebDAV自動送信の解除へ'))
      expect((await db.davGrants.get(mode.id))?.connection).toBe(webdav.revision)
      if (kind === 'disconnect') {
        await store.update((s) => ({ ...s, webdav: null }))
        expect(await db.davGrants.count()).toBe(0)
        return
      }
      await click(button('WebDAV自動送信の解除へ'))
      await click(button('WebDAV自動送信を解除'))
      await vi.waitFor(() => button('WebDAV自動送信の確認へ'))
    }
    expect(await db.davGrants.count()).toBe(0)
    expect(network).not.toHaveBeenCalled()
  },
)

import { SessionDetailPage } from '../src/ui/sessions'
import { session } from './helpers/lifecycle'

it.each([
  ['paused', '自動送信を停止'],
  ['unconfirmed', '照合'],
  ['pauseFailed', '停止を確認できません'],
] as const)('explains automatic delivery status %s', async (davOutcome, label) => {
  const h = await harness(configured({ webdav }))
  const id = crypto.randomUUID()
  await h.db.sessions.add({ ...session(id), endedAt: 100, vaultOutcome: 'saved', davOutcome })
  await h.db.segments.add({ sessionId: id, at: 1, text: '架空の会話', speaker: 'other' })
  h.env.nav.push(<SessionDetailPage id={id} exportOnly />)
  await vi.waitFor(() => expect(top().textContent).toContain(label))
  expect(top().textContent).not.toContain(token)
})

import { authorizeDav } from '../src/github-grants'

it('blocks approval during disconnect even when another view restores the old settings', async () => {
  const { store, db, kv } = await harness(configured({ webdav }))
  const initial = store.get().modes.find((m) => !m.noSave)!
  await store.saveMode({ ...initial, vaultAuto: { mode: initial.id, consent: crypto.randomUUID() } })
  const mode = (await db.modes.get(initial.id))!
  const stale = { settings: store.get().settings, active: () => true }
  await authorizeDav(db, mode, undefined, stale)
  const write = kv.set.bind(kv)
  let raced = false
  vi.spyOn(kv, 'set').mockImplementationOnce(async (key, value) => {
    expect(await db.davGrants.count()).toBe(0)
    expect(await store.verifyWebdav(stale.settings)).toBe(true)
    await expect(authorizeDav(db, mode, undefined, stale)).rejects.toThrow()
    raced = true
    return write(key, value)
  })
  await store.update((s) => ({ ...s, webdav: null }))
  expect(raced).toBe(true)
  await saveSettings(kv, stale.settings)
  await expect(authorizeDav(db, mode, undefined, stale)).rejects.toThrow()
  const fresh = { ...webdav, revision: crypto.randomUUID() }
  await store.update((s) => ({ ...s, webdav: fresh }))
  await authorizeDav(db, mode, undefined, { ...stale, settings: store.get().settings })
  expect((await db.davGrants.get(mode.id))?.connection).toBe(fresh.revision)
})

it('explains how to reconnect after suspension', async () => {
  const { store, db, env } = await harness(configured({ webdav }))
  const mode = store.get().modes.find((m) => !m.noSave)!
  await store.saveMode({ ...mode, vaultAuto: { mode: mode.id, consent: crypto.randomUUID() } })
  await db.davEpoch.put({ id: 'current', revision: null })
  env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-vault"]'))
  await vi.waitFor(() => expect(top().textContent).toContain('自動送信を停止しています'))
  expect(top().textContent).not.toContain('WebDAV自動送信の確認へ')
})
