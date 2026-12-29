// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { projectPreferences } from '../src/backup-preferences'
import { $, byText, click, configured, harness, ion, top } from './helpers/ui'

const key = 'ck_live_' + 'z'.repeat(32)
const account = { id: 'acct_demo', display_name: 'テスト受信箱', status: 'connected', network: 'email' }
const second = { ...account, id: 'acct_b', display_name: '別の受信箱' }
const owner = { user: 'usr_demo', key: 'key_a', scope: 'read' as const }
const revision = crypto.randomUUID()
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
async function setup(other = second) {
  const h = await harness(configured({ chesly: { apiKey: key, owner, revision } }))
  h.env.nav.selectTab('settings')
  await vi.waitFor(() => expect($('[data-testid="nav-modes"]')).toBeTruthy())
  await click($('[data-testid="nav-modes"]'))
  await click($('[data-mode="conversation"]'))
  const fetch = vi.fn(async (url: string) =>
    Response.json(
      url.endsWith('/me')
        ? { user: { id: 'usr_demo' }, key: { id: 'key_a', scope: 'read' } }
        : { accounts: [account, other] },
    ),
  )
  vi.stubGlobal('fetch', fetch)
  await click(byText('受信箱を選ぶ'))
  await click(byText('一覧を取得'))
  await vi.waitFor(() => expect(top().textContent).toContain(account.display_name))
  if (other !== second) expect($('ion-checkbox[aria-label*="acct_b"]').hasAttribute('disabled')).toBe(true)
  await ion($('ion-checkbox[aria-label*="acct_demo"]'), 'ionChange', { checked: true })
  await click(byText('選択内容を確認'))
  expect(top().textContent).not.toContain(second.display_name)
  return { h, fetch }
}
it('stores only the selected account and supports offline clearing', async () => {
  const { h, fetch } = await setup()
  await click(byText('この受信箱を許可'))
  const mode = () => h.store.get().modes.find((m) => m.id === 'conversation')!
  await vi.waitFor(() => expect(mode().inboxes?.accounts).toEqual([{ id: account.id, network: 'email' }]))
  expect(JSON.stringify(projectPreferences(h.store.get().settings, [mode()]))).not.toContain(account.id)
  expect(JSON.stringify(await h.db.modes.get('conversation'))).not.toContain(account.display_name)
  await click(byText('受信箱の許可を解除'))
  await click(byText('許可を解除する'))
  await vi.waitFor(() => expect(mode().inboxes).toBeUndefined())
  expect(fetch).toHaveBeenCalledTimes(4)
})
it('does not inherit inboxes when duplicating', async () => {
  const { h } = await setup()
  await click(byText('この受信箱を許可'))
  await vi.waitFor(() => expect(h.store.get().modes.some((m) => m.inboxes)).toBe(true))
  await click($('[data-testid="duplicate-mode"]'))
  await click($('[data-testid="save-mode"]'))
  await vi.waitFor(() => expect(h.store.get().modes.some((m) => !m.builtin)).toBe(true))
  expect(h.store.get().modes.find((m) => !m.builtin)?.inboxes).toBeUndefined()
})
it('rejects stale mode data', async () => {
  const { h } = await setup()
  await h.db.modes.update('conversation', { name: '別名' })
  await click(byText('この受信箱を許可'))
  await vi.waitFor(() => expect(top().textContent).toContain('保存できません'))
  expect((await h.db.modes.get('conversation'))?.inboxes).toBeUndefined()
})
it.each(['privacy', 'all'] as const)('blocks new permissions during pending %s', async (scope) => {
  const { h, fetch } = await setup()
  await h.db.deletion.put({ scope, id: 'other' })
  await click(byText('この受信箱を許可'))
  await vi.waitFor(() => expect(top().textContent).not.toContain(account.display_name))
  expect(fetch).toHaveBeenCalledTimes(2)
  expect((await h.db.modes.get('conversation'))?.inboxes).toBeUndefined()
})
it.each(['privacy', 'all'] as const)('can revoke offline except during a full wipe (%s)', async (scope) => {
  const { h, fetch } = await setup()
  await click(byText('この受信箱を許可'))
  await vi.waitFor(() => expect(h.store.get().modes.some((m) => m.inboxes)).toBe(true))
  await h.db.deletion.put({ scope, id: 'other' })
  await click(byText('受信箱の許可を解除'))
  await click(byText('許可を解除する'))
  if (scope === 'privacy') await vi.waitFor(() => expect(h.store.get().modes.some((m) => m.inboxes)).toBe(false))
  else await vi.waitFor(() => expect(top().textContent).toContain('保存できません'))
  expect(fetch).toHaveBeenCalledTimes(4)
})
it.each(['scope', 'network', 'disconnected', 'duplicate', 'label'])(
  'discards review on a changed %s',
  async (change) => {
    const { h, fetch } = await setup()
    fetch.mockImplementation(async (url) =>
      Response.json(
        url.endsWith('/me')
          ? { user: { id: owner.user }, key: { id: owner.key, scope: change === 'scope' ? 'full' : 'read' } }
          : {
              accounts: [
                {
                  ...account,
                  ...(change === 'network'
                    ? { network: 'other' }
                    : change === 'disconnected'
                      ? { status: 'disconnected' }
                      : change === 'label'
                        ? { display_name: '変更' }
                        : {}),
                },
                change === 'duplicate' ? account : second,
              ],
            },
      ),
    )
    await click(byText('この受信箱を許可'))
    await vi.waitFor(() => expect(top().textContent).toContain('受信箱を確認できません'))
    expect(top().textContent).not.toContain(account.display_name)
    expect((await h.db.modes.get('conversation'))?.inboxes).toBeUndefined()
  },
)
it('removes the preview on pagehide', async () => {
  const { h, fetch } = await setup()
  window.dispatchEvent(new Event('pagehide'))
  await vi.waitFor(() => expect(top().textContent).not.toContain(account.display_name))
  expect(fetch).toHaveBeenCalledTimes(2)
  expect((await h.db.modes.get('conversation'))?.inboxes).toBeUndefined()
})

import { saveSettings } from '../src/config'
import { BUILTIN_MODES, ModeSchema } from '../src/modes'

it('rejects a new connection revision even with identical owner and token', async () => {
  const { h, fetch } = await setup()
  await saveSettings(h.kv, { ...h.store.get().settings, chesly: { apiKey: key, owner, revision: crypto.randomUUID() } })
  await click(byText('この受信箱を許可'))
  await vi.waitFor(() => expect(top().textContent).not.toContain(account.display_name))
  expect(fetch).toHaveBeenCalledTimes(2)
  expect((await h.db.modes.get('conversation'))?.inboxes).toBeUndefined()
})
it('drops mismatched, empty, duplicated and malformed permissions', () => {
  const mode = BUILTIN_MODES.find((m) => m.id === 'conversation')!
  const ref = { id: account.id, network: account.network }
  const grant = { mode: mode.id, name: mode.name, revision, consent: crypto.randomUUID(), accounts: [ref] }
  expect(ModeSchema.parse({ ...mode, inboxes: grant }).inboxes).toEqual(grant)
  for (const invalid of [
    { mode: 'other' },
    { name: '別名' },
    { revision: '' },
    { consent: '' },
    { accounts: [] },
    { accounts: [ref, ref] },
    { accounts: [account] },
  ]) {
    expect(ModeSchema.parse({ ...mode, inboxes: { ...grant, ...invalid } }).inboxes).toBeUndefined()
  }
})
it('explains suspended access in private mode while retaining offline revocation', async () => {
  const { h, fetch } = await setup()
  await click(byText('この受信箱を許可'))
  await vi.waitFor(() => expect(h.store.get().modes.some((m) => m.inboxes)).toBe(true))
  await h.store.update((s) => ({ ...s, privateMode: true }))
  await vi.waitFor(() => expect(top().textContent).toContain('プライベートモードでは受信箱を利用できません'))
  expect(top().textContent).not.toContain('受信箱を選ぶ')
  await click(byText('受信箱の許可を解除'))
  await click(byText('許可を解除する'))
  await vi.waitFor(() => expect(h.store.get().modes.some((m) => m.inboxes)).toBe(false))
  expect(fetch).toHaveBeenCalledTimes(4)
})
it.each([
  { ...second, id: 'acct_b' + 'a'.repeat(59) },
  { ...second, network: 'a'.repeat(33) },
])('disallows an inbox outside chat query bounds %o', async (other) => {
  await setup(other)
})
it('confirms replacement even when the selected count stays the same', async () => {
  const { h } = await setup()
  await click(byText('この受信箱を許可'))
  await vi.waitFor(() => expect(h.store.get().modes.some((m) => m.inboxes)).toBe(true))
  await click(byText('受信箱を選ぶ'))
  await click(byText('一覧を取得'))
  await vi.waitFor(() => expect(top().textContent).toContain(second.display_name))
  await ion($('ion-checkbox[aria-label*="acct_demo"]'), 'ionChange', { checked: false })
  await ion($('ion-checkbox[aria-label*="acct_b"]'), 'ionChange', { checked: true })
  await click(byText('選択内容を確認'))
  h.overlays.toasts.length = 0
  await click(byText('この受信箱を許可'))
  await vi.waitFor(() =>
    expect(h.store.get().modes.find((m) => m.id === 'conversation')?.inboxes?.accounts).toEqual([
      { id: second.id, network: second.network },
    ]),
  )
  await vi.waitFor(() =>
    expect(h.overlays.toasts.at(-1)).toEqual({ message: '受信箱の選択を保存しました', tone: 'success' }),
  )
})
