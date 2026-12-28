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

async function openNotes() {
  const h = await harness()
  await h.db.vault.add({
    id: crypto.randomUUID(),
    sessionId: crypto.randomUUID(),
    speech: '録音の確認',
    created: 1,
    incomplete: true,
  })
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-vault"]'))
  await click(button('保管庫を開く'))
  await vi.waitFor(() => button('ZIPを作成'))
  return h
}
it('labels notes with missing audio in the vault', async () => {
  await openNotes()
  expect(top().textContent).toContain('一部の音声が抜けています')
})
it('retires a prepared archive before the deletion transaction finishes', async () => {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:before')
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const h = await openNotes()
  await click(button('ZIPを作成'))
  await click([...top().querySelectorAll('ion-item')].find((x) => x.textContent?.includes('録音の確認')) as HTMLElement)
  let done!: () => void
  const pending = new Promise<void>((resolve) => {
    done = resolve
  })
  const { default: Dexie } = await import('dexie')
  const held = h.db.transaction('rw', h.db.vault, () => Dexie.waitFor(pending))
  try {
    await click(button('ノートを削除'))
    await settle()
    expect(revoke).toHaveBeenCalledWith('blob:before')
    expect(top().textContent).not.toContain('ZIPを保存')
  } finally {
    done()
    await held
    await settle()
  }
})
it('shows a failed OS share after leaving the foreground', async () => {
  let fail!: (e: Error) => void
  const pending = new Promise<void>((_, reject) => {
    fail = reject
  })
  const share = vi.fn(() => pending)
  vi.stubGlobal('navigator', { share, canShare: () => true })
  try {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:sharing')
    await openNotes()
    await click(button('ZIPを作成'))
    await click(button('ZIPを共有'))
    expect(share).toHaveBeenCalledOnce()
    window.dispatchEvent(new Event('pagehide'))
    await settle()
    fail(new DOMException('test', 'DataError'))
    await vi.waitFor(() => expect(top().textContent).toContain('共有できませんでした。'))
  } finally {
    vi.unstubAllGlobals()
  }
})

it('requires consent for copying to the document library and explains later AI use', async () => {
  const h = await openNotes()
  h.overlays.confirmAnswers.push(false, true)
  await click(button('今すぐ資料に同期'))
  expect(h.overlays.confirmMessages.at(-1)).toContain('本文がAIに送られる')
  expect(await h.db.files.count()).toBe(0)
  await click(button('今すぐ資料に同期'))
  await vi.waitFor(() => expect(h.overlays.toasts.at(-1)?.message).toContain('1件追加'))
  expect(await h.db.files.count()).toBe(1)
})

it('clears the lens on visibility loss alone and removes its listener', async () => {
  const { VaultReader } = await import('../src/lifecycle/vault-reader')
  const h = await harness()
  const exit = vi.fn(() => reader.dispose())
  const reader = new VaultReader(h.db, h.store.get().settings, () => {}, exit)
  reader.open()
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  document.dispatchEvent(new Event('visibilitychange'))
  expect(exit).toHaveBeenCalledOnce()
  document.dispatchEvent(new Event('visibilitychange'))
  expect(exit).toHaveBeenCalledOnce()
})

it.each([
  ['unconfirmed', '結果を確認できていません。'],
  ['saved', '保存しました。'],
  ['full', '保管庫は100件までです。'],
  ['skipped', '保存を見送りました。'],
] as const)('§217 displays %s and retains manual review', async (vaultOutcome, notice) => {
  const { db, env } = await harness()
  const id = crypto.randomUUID()
  await db.sessions.add({ ...session(id), endedAt: 100, vaultOutcome })
  await db.segments.add({ sessionId: id, at: 5, text: '確認できる発言', speaker: 'other' })
  env.nav.push(<SessionDetailPage id={id} exportOnly />)
  await vi.waitFor(() => expect(top().textContent).toContain('終了時の自動保存　' + notice))
  if (vaultOutcome === 'saved') return
  expect(top().textContent).not.toContain('手動で保存できます')
  await click(button('Obsidian 用のノートを確認'))
  await vi.waitFor(() => button('保管庫に保存'))
  expect(top().textContent).toContain('確認できる発言')
  await click(button('保管庫に保存'))
  await vi.waitFor(() => expect(top().textContent).toContain('端末内に保存しました'))
  expect(await db.vault.count()).toBe(1)
})

it('§217 exposes skipped status without offering an incomplete transcript', async () => {
  const { db, env } = await harness()
  const id = crypto.randomUUID()
  await db.sessions.add({ ...session(id), endedAt: 100, saveIncomplete: true, vaultOutcome: 'skipped' })
  await db.segments.add({ sessionId: id, at: 5, text: '一部だけ', speaker: 'other' })
  env.nav.push(<SessionDetailPage id={id} exportOnly />)
  await vi.waitFor(() => expect(top().textContent).toContain('終了時の自動保存　保存を見送りました。'))
  expect(top().textContent).not.toContain('Obsidian 用のノートを確認')
})

it('§218 confirms the batch and displays the origin without file names', async () => {
  const h = await harness()
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-vault"]'))
  await click(button('Markdownを取り込む'))
  const input = $('[data-testid="vault-markdown"]')
  Object.defineProperty(input, 'files', {
    configurable: true,
    value: [
      new File([' '.repeat(81) + '\u2800\u200b架空の記述\n\t次の行'], '個人名.md'),
      new File(['別の記述'], '他.md'),
    ],
  })
  input.dispatchEvent(new Event('change', { bubbles: true }))
  await vi.waitFor(() => expect(top().textContent).toContain('架空の記述'))
  expect(top().textContent).not.toContain('個人名')
  expect(top().textContent).toContain('架空の記述\n\t次の行')
  expect(
    Array.from(top().querySelectorAll('p')).find((p) => p.textContent.includes('架空の記述'))?.style.whiteSpace,
  ).toBe('pre-wrap')
  h.overlays.confirmAnswers.push(false, true)
  await click(button('取り込みを確認'))
  expect(await h.db.vault.count()).toBe(0)
  await click(button('取り込みを確認'))
  await vi.waitFor(() => expect(button('保管庫を開く')).toBeTruthy())
  expect(await h.db.vault.count()).toBe(2)
  await click(button('保管庫を開く'))
  await vi.waitFor(() => expect(top().textContent).toContain('取込 1　'))
})

it('§218 accepts a system picker return but clears a prepared preview when covered', async () => {
  const h = await harness()
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-vault"]'))
  await click(button('Markdownを取り込む'))
  const input = $('[data-testid="vault-markdown"]')
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  document.dispatchEvent(new Event('visibilitychange'))
  await settle()
  Object.defineProperty(input, 'files', { configurable: true, value: [new File(['外部のノート'], 'test.md')] })
  input.dispatchEvent(new Event('change', { bubbles: true }))
  await settle()
  expect(top().textContent).not.toContain('外部のノート')
  hidden.mockReturnValue(false)
  document.dispatchEvent(new Event('visibilitychange'))
  await vi.waitFor(() => expect(top().textContent).toContain('外部のノート'))
  top().dispatchEvent(new Event('ionViewWillLeave'))
  await settle()
  expect(top().textContent).not.toContain('外部のノート')
  expect(await h.db.vault.count()).toBe(0)
})
