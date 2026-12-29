// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { saveSettings } from '../src/config'
import { OBSIDIAN_ORIGINS } from '../src/providers'
import { vaultFilename, vaultMarkdown } from '../src/vault'
import { $, byText, click, configured, harness, ion, settle, top } from './helpers/ui'

const hosts = OBSIDIAN_ORIGINS as Set<string>
const origin = 'https://vault.example.org'
const obsidian = { origin, apiKey: 'g2obs_' + 'x'.repeat(43), revision: crypto.randomUUID() }
const button = (s: string) => byText(s, 'ion-button')
beforeEach(() => {
  hosts.add(origin)
  vi.stubGlobal('origin', 'https://app.example.org')
})
afterEach(() => {
  hosts.clear()
  vi.unstubAllGlobals()
})
it.each(['verify', 'send', 'cancel', 'covered', 'double', 'stale', 'unchecked', 'import', 'private', 'old'] as const)(
  'manual Obsidian from the phone %s',
  async (kind) => {
    const settings = configured({ obsidian, privateMode: kind === 'private' })
    const h = await harness(settings)
    h.env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-vault"]'))
    const id = crypto.randomUUID()
    const note = {
      id,
      sessionId: crypto.randomUUID(),
      speech: '架空の会話',
      created: 100,
      incomplete: false,
      ...(kind === 'verify' || kind === 'old'
        ? {
            obsidian: {
              started: 1,
              attempt: crypto.randomUUID(),
              status: 'unknown' as const,
              revision: kind === 'old' ? crypto.randomUUID() : obsidian.revision,
            },
          }
        : {}),
      ...(kind === 'import' ? { source: 'markdown' as const, position: 1, sessionId: 'markdown:' + id } : {}),
    }
    await h.db.vault.add(note)
    const network = vi.fn(async (_url: string, i: RequestInit) =>
      i.method === 'GET'
        ? new Response(vaultMarkdown(note, settings))
        : new Response(null, { status: i.method === 'PUT' ? 204 : 404 }),
    )
    vi.stubGlobal('fetch', network)
    if (kind === 'private') {
      expect(top().textContent).not.toContain('保管庫を開く')
      return
    }
    await click(button('保管庫を開く'))
    await vi.waitFor(() => button('ZIPを作成'))
    await click(
      [...top().querySelectorAll('ion-item')].find((el) => el.textContent?.includes(note.speech)) as HTMLElement,
    )
    if (kind === 'import') {
      expect(top().textContent).not.toContain('Obsidianへの送信内容を確認')
      return
    }
    await click(button('Obsidianへの送信内容を確認'))
    expect(top().textContent).toContain(vaultFilename(note))
    expect(top().textContent).toContain(vaultMarkdown(note, settings))
    expect(top().textContent).toContain(origin + '/vault/G2/')
    expect(network).not.toHaveBeenCalled()
    if (kind === 'old') {
      expect(top().textContent).toContain('以前のObsidian接続')
      expect(top().textContent).not.toContain('送信せずに保存先と照合')
      return
    }
    const send = button(kind === 'verify' ? '送信せずに保存先と照合' : 'この1件をObsidianに送る')
    expect(send.hasAttribute('disabled')).toBe(true)
    if (kind !== 'unchecked') await ion($('ion-checkbox'), 'ionChange', { checked: true })
    if (kind === 'cancel') await click(button('一覧に戻る'))
    if (kind === 'covered') top().dispatchEvent(new Event('ionViewWillLeave'))
    if (kind === 'stale') await saveSettings(h.kv, { ...settings, obsidian: null })
    await click(send)
    if (kind === 'double') await click(send)
    if (['cancel', 'covered', 'unchecked', 'stale'].includes(kind)) {
      if (kind === 'stale') await vi.waitFor(() => expect(top().textContent).toContain('中止しました'))
      expect(network).not.toHaveBeenCalled()
      return
    }
    await vi.waitFor(() =>
      expect(top().textContent).toContain(kind === 'verify' ? '作成者は確認できません' : 'Obsidianに保存し'),
    )
    expect(network.mock.calls.map(([, i]) => i.method)).toEqual(kind === 'verify' ? ['GET'] : ['PUT', 'GET'])
  },
)
