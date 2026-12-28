// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionDetailPage } from '../src/ui/sessions'
import { session } from './helpers/lifecycle'
import { $, byText, click, harness, settle, top } from './helpers/ui'

afterEach(() => vi.restoreAllMocks())
const button = (label: string) => byText(label, 'ion-button')
it('reviews local speech, archives and revokes its download on deletion', async () => {
  const h = await harness()
  const { db, env } = h
  const id = crypto.randomUUID()
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:vault')
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  await db.sessions.add({ ...session(id), endedAt: 100 })
  await db.segments.add({ sessionId: id, at: 5, text: '端末で確認', speaker: 'other' })
  env.nav.push(<SessionDetailPage id={id} exportOnly />)
  await vi.waitFor(() => button('Obsidian 用のノートを確認'))
  await click(button('Obsidian 用のノートを確認'))
  await vi.waitFor(() => button('保管庫に保存'))
  expect(top().textContent).toContain('端末で確認')
  expect(await db.vault.count()).toBe(0)
  await click(button('保管庫に保存'))
  await vi.waitFor(() => expect(top().textContent).toContain('端末内に保存しました'))
  env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-vault"]'))
  await click(button('保管庫を開く'))
  await vi.waitFor(() => button('ZIPを作成'))
  await click(button('ZIPを作成'))
  expect(create).toHaveBeenCalledOnce()
  expect(button('ZIPを保存')).toBeTruthy()
  const row = [...top().querySelectorAll('ion-item')].find((x) => x.textContent?.includes('端末で確認'))!
  await click(row as HTMLElement)
  await click(button('ノートを削除'))
  await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:vault'))
  expect(await db.vault.count()).toBe(0)
})
it.each(['private', 'covered', 'background', 'tab'])('discards the download and hides speech on %s', async (kind) => {
  const h = await harness()
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:private')
  await h.db.vault.add({
    id: crypto.randomUUID(),
    sessionId: crypto.randomUUID(),
    speech: 'この発言を隠す',
    created: 1,
    incomplete: false,
  })
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-vault"]'))
  await click(button('保管庫を開く'))
  await vi.waitFor(() => button('ZIPを作成'))
  await click(button('ZIPを作成'))
  expect(top().textContent).toContain('この発言を隠す')
  expect(button('ZIPを保存')).toBeTruthy()
  if (kind === 'private') await h.env.store.update((s) => ({ ...s, privateMode: true }))
  if (kind === 'covered') top().dispatchEvent(new Event('ionViewWillLeave'))
  if (kind === 'background') window.dispatchEvent(new Event('pagehide'))
  if (kind === 'tab') h.env.nav.selectTab('home')
  await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:private'))
  expect(document.body.textContent).not.toContain('この発言を隠す')
  expect(document.body.textContent).not.toContain('ZIPを保存')
})
