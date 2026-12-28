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

it.each([
  'preview',
  'covered',
  'unsafe',
  'blank',
  'spaces',
  'cancel',
  'interrupt',
  'settings',
  'late',
  'denied',
  'aborted',
])('§219 folder copy %s', async (kind) => {
  const { env, db } = await harness()
  let release!: () => void
  const writing = new Promise<void>((resolve) => {
    release = resolve
  })
  const stream = { write: vi.fn(() => writing), abort: vi.fn(async () => {}), close: vi.fn(async () => {}) }
  const getFileHandle = vi.fn(async (_name: string, options?: FileSystemGetFileOptions) => {
    if (options?.create) return { getFile: async () => new File([], 'note.md'), createWritable: async () => stream }
    throw new DOMException('', 'NotFoundError')
  })
  const name =
    kind === 'blank' ? '\u2800' : kind === 'spaces' ? '会議  記録' : kind === 'unsafe' ? 'a\u202eb' : '架空の保存先'
  const queryPermission = vi.fn(async () => 'granted')
  const picker = vi.fn(async () => {
    if (kind === 'late') await writing
    if (kind === 'denied' || kind === 'aborted')
      throw new DOMException(name, kind === 'denied' ? 'NotAllowedError' : 'AbortError')
    return { name, queryPermission, getFileHandle }
  })
  vi.stubGlobal('isSecureContext', true)
  vi.stubGlobal('showDirectoryPicker', picker)
  vi.stubGlobal(
    'navigator',
    Object.create(navigator, {
      locks: { value: { request: (_name: string, _options: unknown, run: (lock: unknown) => unknown) => run({}) } },
    }),
  )
  try {
    await db.vault.add({
      id: crypto.randomUUID(),
      sessionId: 'one',
      created: 1,
      incomplete: false,
      speech: '架空の文',
    })
    env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-vault"]'))
    await click(button('コピー先フォルダを選ぶ'))
    expect(picker).toHaveBeenCalledWith({ mode: 'readwrite' })
    if (kind === 'late' || kind === 'denied' || kind === 'aborted') {
      if (kind === 'late') {
        top().dispatchEvent(new Event('ionViewWillLeave'))
        release()
        await settle()
      } else
        await vi.waitFor(() =>
          expect(top().textContent).toContain(kind === 'denied' ? 'フォルダを選べません' : '選択を中止しました'),
        )
      expect(queryPermission).not.toHaveBeenCalled()
      expect(getFileHandle).not.toHaveBeenCalled()
      expect(top().textContent).not.toContain(name)
      expect(button('コピー先フォルダを選ぶ').hasAttribute('disabled')).toBe(false)
      return
    }
    if (kind === 'unsafe' || kind === 'blank') {
      await vi.waitFor(() => expect(top().textContent).toContain('フォルダ名を安全に表示できません'))
      expect(getFileHandle).not.toHaveBeenCalled()
      return
    }
    await vi.waitFor(() => button('新しいノートをコピー'))
    expect(top().textContent).toContain(name)
    expect(top().textContent).toContain('全モードのノートと取り込んだノート')
    if (kind === 'spaces') {
      const label = top().querySelector('bdi')
      expect(label?.style.whiteSpace).toBe('pre-wrap')
      expect(label?.style.overflowWrap).toBe('anywhere')
    }
    expect(getFileHandle.mock.calls).toEqual([[expect.stringMatching(/^G2-.*\.md$/)]])
    if (kind === 'cancel' || kind === 'interrupt') {
      await click(button('新しいノートをコピー'))
      await vi.waitFor(() => expect(stream.write).toHaveBeenCalledOnce())
      expect(top().textContent).not.toContain('中断')
      if (kind === 'cancel') await click(button('中止'))
      else await click(button('保管庫を開く'))
      release()
      await vi.waitFor(() => expect(stream.abort).toHaveBeenCalledOnce())
      expect(stream.close).not.toHaveBeenCalled()
      expect(top().textContent).toContain('中断')
      expect(top().textContent).not.toContain(name)
      return
    }
    if (kind === 'settings') await env.store.update((s) => ({ ...s }))
    else if (kind === 'covered') top().dispatchEvent(new Event('ionViewWillLeave'))
    else await click(button('閉じる'))
    await vi.waitFor(() => expect(top().textContent).not.toContain(name))
    expect(getFileHandle).toHaveBeenCalledOnce()
  } finally {
    vi.unstubAllGlobals()
  }
})

it('§219 reports only verified files after a partial copy', async () => {
  const { env, db } = await harness()
  let bytes = new Uint8Array()
  let created = ''
  let committed = false
  const file = {
    isSameEntry: async () => true,
    getFile: async () => new File([committed ? bytes : new Uint8Array()], 'note.md'),
    createWritable: async () => ({
      write: async (data: Uint8Array) => {
        bytes = new Uint8Array(data)
      },
      close: async () => {
        committed = true
      },
      abort: async () => {},
    }),
  }
  const getFileHandle = vi.fn(async (name: string, options?: FileSystemGetFileOptions) => {
    if (name === created) return file
    if (!options?.create) throw new DOMException('', 'NotFoundError')
    if (created) throw new DOMException('', 'QuotaExceededError')
    created = name
    return file
  })
  vi.stubGlobal('isSecureContext', true)
  vi.stubGlobal('showDirectoryPicker', async () => ({
    name: '架空の保存先',
    queryPermission: async () => 'granted',
    getFileHandle,
  }))
  vi.stubGlobal(
    'navigator',
    Object.create(navigator, {
      locks: { value: { request: (_name: string, _options: unknown, run: (lock: unknown) => unknown) => run({}) } },
    }),
  )
  try {
    for (const created of [1, 2, 3])
      await db.vault.add({
        id: crypto.randomUUID(),
        sessionId: String(created),
        created,
        incomplete: false,
        speech: '架空の文' + created,
      })
    env.nav.selectTab('settings')
    await settle()
    await click($('[data-testid="nav-vault"]'))
    await click(button('コピー先フォルダを選ぶ'))
    await vi.waitFor(() => button('新しいノートをコピー'))
    await click(button('新しいノートをコピー'))
    await vi.waitFor(() => expect(top().textContent).toContain('中断'))
    expect(top().textContent).toContain('保存確認済み 1件')
    expect(top().textContent).toContain('未確認 2件')
    expect(getFileHandle.mock.calls.filter(([, options]) => options?.create)).toHaveLength(2)
  } finally {
    vi.unstubAllGlobals()
  }
})

it.each(['insecure', 'noPicker', 'noLock', 'invalidLock'])(
  '§219 keeps ZIP available without directory support %s',
  async (kind) => {
    const { env, db } = await harness()
    const picker = vi.fn()
    vi.stubGlobal('isSecureContext', kind !== 'insecure')
    vi.stubGlobal('showDirectoryPicker', kind === 'noPicker' ? undefined : picker)
    const locks = kind === 'noLock' ? undefined : { request: kind === 'invalidLock' ? true : vi.fn() }
    vi.stubGlobal('navigator', Object.create(navigator, { locks: { value: locks } }))
    try {
      await db.vault.add({
        id: crypto.randomUUID(),
        sessionId: 'one',
        created: 1,
        incomplete: false,
        speech: '架空の文',
      })
      env.nav.selectTab('settings')
      await settle()
      await click($('[data-testid="nav-vault"]'))
      expect(top().textContent).toContain('フォルダに直接保存できません')
      expect(top().textContent).not.toContain('コピー先フォルダを選ぶ')
      await click(button('保管庫を開く'))
      await vi.waitFor(() => button('ZIPを作成'))
      expect(picker).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  },
)

it.each(['approve', 'cancel', 'covered', 'unsafe', 'duplicate'] as const)(
  '§220 separate mode authorization %s',
  async (kind) => {
    const { env, db } = await harness()
    const mode = env.store.get().modes.find((m) => !m.noSave)!
    await env.store.saveMode({ ...mode, vaultAuto: { mode: mode.id, consent: crypto.randomUUID() } })
    if (kind === 'duplicate') {
      const other = env.store.get().modes.find((m) => m.id !== mode.id)!
      await env.store.saveMode({ ...other, name: mode.name })
    }
    const name = kind === 'unsafe' ? '\u2800' : '架空の専用先'
    vi.stubGlobal('isSecureContext', true)
    vi.stubGlobal('showDirectoryPicker', async () =>
      Object.assign(Object.create({ queryPermission: async () => 'granted' }), { name }),
    )
    vi.stubGlobal('navigator', Object.create(navigator, { locks: { value: { request: vi.fn() } } }))
    try {
      env.nav.selectTab('settings')
      await settle()
      await click($('[data-testid="nav-vault"]'))
      if (kind === 'duplicate') {
        await vi.waitFor(() => expect(top().textContent).toContain('同名のモードがあるため自動コピーは停止'))
        expect(top().textContent).not.toContain('自動コピー先を選ぶ')
        return
      }
      await vi.waitFor(() => button('自動コピー先を選ぶ'))
      await click(button('自動コピー先を選ぶ'))
      expect(await db.folderGrants.count()).toBe(0)
      if (kind === 'unsafe') {
        expect(top().textContent).toContain('安全に表示できません')
        expect(top().textContent).not.toContain('自動コピーを許可する')
        return
      }
      expect(top().textContent).toContain(mode.name)
      expect(top().textContent).toContain(name)
      if (kind === 'approve') {
        await click(button('自動コピーを許可する'))
        await vi.waitFor(() => button('自動コピーを解除'))
        expect((await db.folderGrants.get(mode.id))?.directory.name).toBe(name)
        await click(button('自動コピーを解除'))
        await vi.waitFor(() => expect(top().textContent).toContain('解除しました'))
      } else if (kind === 'cancel') await click(button('キャンセル'))
      else top().dispatchEvent(new Event('ionViewWillLeave'))
      await vi.waitFor(() => expect(top().textContent).not.toContain(name))
      expect(await db.folderGrants.count()).toBe(0)
    } finally {
      vi.unstubAllGlobals()
    }
  },
)
it.each([
  ['verified', '保存した内容を確認'],
  [
    'permission',
    '権限がありません。設定の「Obsidian 保管庫」で保存先を選び直してください。手動コピーは全モードと取り込んだノートが対象です。',
  ],
  ['conflict', '同名のファイル'],
  ['unconfirmed', '結果は未確認'],
  ['skipped', 'コピーを見送り'],
] as const)('§220 copy outcome %s', async (folderOutcome, notice) => {
  const { db, env } = await harness()
  const id = crypto.randomUUID()
  await db.sessions.add({ ...session(id), endedAt: 100, vaultOutcome: 'saved', folderOutcome })
  await db.segments.add({ sessionId: id, at: 5, text: '架空の文', speaker: 'other' })
  env.nav.push(<SessionDetailPage id={id} exportOnly />)
  await vi.waitFor(() => expect(top().textContent).toContain('フォルダへの自動コピー　' + notice))
})
