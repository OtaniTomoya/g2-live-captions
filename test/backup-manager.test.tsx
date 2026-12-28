// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { beforeEach, expect, it, vi } from 'vitest'
import { BACKUP_WORKERS } from '../src/providers'
import { BackupManager } from '../src/ui/backup-manager'
import { Page } from '../src/ui/common'
import { $, byText, click, harness, input, settle, top } from './helpers/ui'

const origin = 'https://audio.invalid'
const key = 'g2bc_' + 'abcdefghij'.repeat(4) + 'abA'
const fetcher = vi.fn<typeof fetch>()
beforeEach(() => {
  const workers = BACKUP_WORKERS as Set<string>
  const saved = [...workers]
  workers.clear()
  workers.add(origin)
  vi.stubGlobal('origin', 'https://app.invalid')
  vi.stubGlobal('fetch', fetcher.mockReset())
  return () => {
    workers.clear()
    for (const site of saved) workers.add(site)
    vi.unstubAllGlobals()
  }
})
async function open(translate?: unknown) {
  const { env, overlays } = await harness()
  if (translate) Object.assign(env, { translate })
  const host = new AbortController()
  Object.assign(env.controller, { playbackSignal: host.signal })
  env.nav.selectTab('settings')
  await settle()
  env.nav.push(
    <Page title="録音">
      <BackupManager />
    </Page>,
  )
  await settle()
  await click(byText('バックアップを管理', 'ion-button'))
  await input($('ion-input'), key)
  expect(fetcher).not.toHaveBeenCalled()
  return { env, overlays, host }
}
it.each(['host', 'pagehide', 'navigation', 'lock'])('locks during loading on %s', async (kind) => {
  const { env, host } = await open()
  fetcher.mockImplementation(() => new Promise(() => {}))
  await click(byText('バックアップ一覧を読み込む', 'ion-button'))
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
  if (kind === 'host') host.abort()
  if (kind === 'pagehide') window.dispatchEvent(new Event('pagehide'))
  if (kind === 'navigation') env.nav.selectTab('home')
  if (kind === 'lock') await click(byText('閉じてロック', 'ion-button'))
  await vi.waitFor(() => expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true))
  if (kind === 'navigation') env.nav.selectTab('settings')
  await settle()
  expect(top().querySelector('ion-input')).toBeNull()
  expect(top().textContent).not.toContain(key)
})
it('locks on same-tab coverage while a listing is pending', async () => {
  await open()
  fetcher.mockImplementation(() => new Promise(() => {}))
  await click(byText('バックアップ一覧を読み込む', 'ion-button'))
  const page = $('ion-input').closest('.ion-page')!
  page.dispatchEvent(new Event('ionViewWillLeave'))
  await settle()
  expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  expect(top().querySelector('ion-input')).toBeNull()
})
it.each(['remove', 'wipe'])('confirms %s against the visible list and invalidates it', async (op) => {
  const { overlays } = await open()
  const revision = crypto.randomUUID()
  const id = crypto.randomUUID()
  const row = { id, base: crypto.randomUUID(), created: 1, expires: 1 + 730 * 86400000, size: 99 }
  fetcher
    .mockResolvedValueOnce(Response.json({ revision, generations: [row] }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  await click(byText('バックアップ一覧を読み込む', 'ion-button'))
  await vi.waitFor(() => expect(top().textContent).toContain(id))
  overlays.confirmAnswers.push(false, true)
  const label = op === 'remove' ? 'このバックアップを削除' : 'バックアップを全件削除'
  await click(byText(label, 'ion-button'))
  expect(fetcher).toHaveBeenCalledTimes(1)
  await click(byText(label, 'ion-button'))
  await vi.waitFor(() => expect(top().textContent).toContain('保存先から削除しました'))
  expect(top().textContent).not.toContain(id)
  expect(JSON.parse(new Headers(fetcher.mock.calls[1]?.[1]?.headers).get('x-backup-command')!)).toEqual({
    op,
    revision,
    ...(op === 'remove' && { id }),
  })
})
it('requires a saved key and separate approval for each upload', async () => {
  const { overlays } = await open()
  fetcher
    .mockResolvedValueOnce(Response.json({ revision: crypto.randomUUID(), generations: [] }))
    .mockResolvedValueOnce(new Response(null, { status: 201 }))
  await click(byText('バックアップ一覧を読み込む', 'ion-button'))
  await vi.waitFor(() => expect(top().textContent).toContain('新しいバックアップを作る'))
  await click(byText('新しいバックアップを作る', 'ion-button'))
  const secret = top().textContent!.match(/g2bk_[\w-]{43}/)![0]
  await click(byText('控えたので隠す', 'ion-button'))
  expect(top().textContent).not.toContain(secret)
  const repeat = top().querySelectorAll('ion-input')[1]!
  await input(repeat, key)
  await click(byText('保存内容を確認', 'ion-button'))
  expect(top().textContent).toContain('一致しません')
  expect(fetcher).toHaveBeenCalledTimes(1)
  overlays.confirmAnswers.push(true)
  await input(repeat, secret)
  await click(byText('保存内容を確認', 'ion-button'))
  await vi.waitFor(() => expect(top().textContent).toContain('保存しました'))
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(JSON.stringify(fetcher.mock.calls)).not.toContain(secret)
  expect(top().querySelectorAll('ion-input')).toHaveLength(1)
})
it('exposes management in private builds only and warns before device reset', async () => {
  const { env, overlays } = await harness()
  env.nav.selectTab('settings')
  await settle()
  await click(byText('バックアップを管理', 'ion-button'))
  expect(top().textContent).toContain('バックアップ一覧を読み込む')
  await click($('[data-testid="nav-data"]'))
  overlays.confirmAnswers.push(false)
  await click($('[data-testid="delete-all"]'))
  await vi.waitFor(() => expect(overlays.confirmMessages.at(-1)).toContain('保存先のバックアップは残ります'))
  expect(fetcher).not.toHaveBeenCalled()
})
it('omits all backup controls without a private destination', async () => {
  ;(BACKUP_WORKERS as Set<string>).clear()
  const { env } = await harness()
  env.nav.selectTab('settings')
  await settle()
  expect(top().textContent).not.toContain('バックアップを管理')
  expect(fetcher).not.toHaveBeenCalled()
})
it('locks on settings changes and does not retain a generated recovery key', async () => {
  const { env } = await open()
  fetcher.mockResolvedValueOnce(Response.json({ revision: crypto.randomUUID(), generations: [] }))
  await click(byText('バックアップ一覧を読み込む', 'ion-button'))
  await vi.waitFor(() => expect(top().textContent).toContain('新しいバックアップを作る'))
  await click(byText('新しいバックアップを作る', 'ion-button'))
  expect(top().textContent).toContain('g2bk_')
  await env.store.update((s) => ({ ...s, appearance: 'dark' }))
  await settle()
  expect(top().textContent).not.toContain('g2bk_')
  expect(top().querySelector('ion-input')).toBeNull()
  expect(fetcher).toHaveBeenCalledTimes(1)
})

import { ion } from './helpers/ui'

it.each(['failure', 'decline', 'verified'])(
  'keeps local privacy on independently of cloud deletion: %s',
  async (outcome) => {
    const { env, overlays } = await harness()
    env.nav.selectTab('settings')
    await settle()
    await click(byText('バックアップを管理', 'ion-button'))
    await ion($('[data-field="privateMode"]'), 'ionChange', { checked: true })
    await vi.waitFor(() => expect(top().textContent).toContain('保存先の削除は未確認'))
    expect(fetcher).not.toHaveBeenCalled()
    await click(byText('保存先の削除手続き', 'ion-button'))
    expect(top().textContent).not.toContain('バックアップ一覧を読み込む')
    await input($('ion-input[label="バックアップの認証キー"]'), key)
    const listing = () => Response.json({ revision: crypto.randomUUID(), generations: [] })
    fetcher
      .mockResolvedValueOnce(listing())
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(outcome === 'failure' ? new Response(null, { status: 503 }) : listing())
    overlays.confirmAnswers.push(outcome !== 'decline')
    await click(byText('件数を調べて削除を確認', 'ion-button'))
    await vi.waitFor(() =>
      expect(top().textContent).toContain(
        outcome === 'verified'
          ? '削除後に0件を確認しました'
          : outcome === 'failure'
            ? 'もう一度手続きしてください'
            : '削除は未確認です',
      ),
    )
    expect(env.store.get().settings.privateMode).toBe(true)
    expect(fetcher).toHaveBeenCalledTimes(outcome === 'decline' ? 1 : 3)
    expect(($('ion-input[label="バックアップの認証キー"]') as HTMLIonInputElement).value ?? '').toBe('')
    await click(byText('件数を調べて削除を確認', 'ion-button'))
    expect(fetcher).toHaveBeenCalledTimes(outcome === 'decline' ? 1 : 3)
    expect(overlays.confirmMessages.at(-1)).toContain(origin)
    expect(top().textContent).not.toContain('新しいバックアップを作る')
  },
)

import { session } from './helpers/lifecycle'

it.each(['lost', 'leave'])('reveals the same generation before sending even on %s', async (kind) => {
  const { env, overlays, host } = await open()
  const id = crypto.randomUUID()
  await env.store.db.sessions.add({ ...session(id), endedAt: 150 })
  await env.store.db.cues.add({
    id: 1,
    sessionId: id,
    kind: 'action',
    at: 110,
    label: '回答',
    text: '提出',
    trigger: '要点',
    quiet: false,
  })
  fetcher
    .mockResolvedValueOnce(Response.json({ revision: crypto.randomUUID(), generations: [] }))
    .mockImplementationOnce(() => (kind === 'lost' ? Promise.reject(Error('lost')) : new Promise(() => {})))
  await click(byText('バックアップ一覧を読み込む', 'ion-button'))
  await vi.waitFor(() => expect(top().textContent).toContain('新しいバックアップを作る'))
  await click(byText('新しいバックアップを作る', 'ion-button'))
  const generation = top().textContent!.match(/[a-f0-9-]{36}/)?.[0]
  const secret = top().textContent!.match(/g2bk_[\w-]{43}/)![0]
  await click(byText('控えたので隠す', 'ion-button'))
  await input(top().querySelectorAll('ion-input')[1]!, secret)
  await click(byText('保存内容を確認', 'ion-button'))
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2))
  if (kind === 'leave') host.abort()
  else await vi.waitFor(() => expect(top().textContent).toContain('保存の結果が分かりません'))
  expect(overlays.confirmMessages.at(-1)).toContain('AIの提案・回答1件')
  expect(overlays.confirmMessages.at(-1)).toContain('コード')
  expect(JSON.parse(new Headers(fetcher.mock.calls[1]?.[1]?.headers).get('x-backup-command')!).id).toBe(generation)
})
it('locks and refuses another unlock while translation owns the glasses', async () => {
  const listeners = new Set<() => void>()
  let running = false
  await open({
    getTranslateState: () => ({
      running,
      pairs: [],
      partial: '',
      pendingSource: '',
      mic: 'glasses',
      busy: false,
      closeError: false,
      bridge: true,
      statusLine: '',
      statusSeverity: null,
      sttError: false,
      stoppedByProvider: null,
      todayCalls: 0,
    }),
    subscribe: (fn: () => void) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  })
  fetcher.mockImplementationOnce(() => new Promise(() => {}))
  await click(byText('バックアップ一覧を読み込む', 'ion-button'))
  running = true
  for (const fn of [...listeners]) fn()
  await settle()
  expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  expect(top().textContent).not.toContain('バックアップを管理')
  expect(top().querySelector('ion-input')).toBeNull()
})
it('points to the private deletion action before reset', async () => {
  const { env, overlays } = await harness()
  env.nav.selectTab('settings')
  await settle()
  await env.store.update((s) => ({ ...s, privateMode: true }))
  await click($('[data-testid="nav-data"]'))
  overlays.confirmAnswers.push(false)
  await click($('[data-testid="delete-all"]'))
  await vi.waitFor(() => expect(overlays.confirmMessages.at(-1)).toContain('保存先の削除手続き'))
})

import { newBackupSecret, sealBackup } from '../src/backup-cipher'
import { createSnapshot } from '../src/backup-snapshot'
import { AppDB, loadModes } from '../src/db'

it.each(['success', 'apply', 'ai', 'decline', 'wrong', 'leave'])(
  'authenticates and obtains two independent approvals: %s',
  async (kind) => {
    const { env, overlays, host } = await open()
    const source = new AppDB(crypto.randomUUID())
    try {
      await source.open()
      await loadModes(source)
      const id = crypto.randomUUID()
      await source.sessions.add({ ...session(id), endedAt: 100 })
      const settings = env.store.get().settings
      const signal = new AbortController().signal
      const secret = newBackupSecret()
      const { bytes } = await createSnapshot(source, { ...settings, appearance: 'dark' }, () => true, signal)
      const { cmd, envelope } = await sealBackup(
        { origin, secret, settings, active: () => true, signal },
        crypto.randomUUID(),
        bytes,
      )
      const row = { id: cmd.id, base: cmd.revision, created: 1, expires: 1 + 730 * 86400000, size: cmd.size }
      fetcher
        .mockResolvedValueOnce(Response.json({ revision: crypto.randomUUID(), generations: [row] }))
        .mockResolvedValueOnce(new Response(envelope, { headers: { 'Content-Type': 'application/octet-stream' } }))
      await env.store.db.retention.put({
        id: 'local',
        days: 30,
        checked: 0,
        revision: crypto.randomUUID(),
        pending: [],
      })
      await click(byText('バックアップ一覧を読み込む', 'ion-button'))
      await vi.waitFor(() => expect(top().textContent).toContain(row.id))
      await input($('ion-input[label="復元用の復旧キー"]'), kind === 'wrong' ? newBackupSecret() : secret)
      overlays.confirmAnswers.push(kind !== 'ai', kind !== 'decline', kind === 'apply')
      let resume!: (v: boolean) => void
      const pending = new Promise<boolean>((resolve) => {
        resume = resolve
      })
      if (kind === 'leave') vi.spyOn(overlays, 'confirm').mockReturnValueOnce(pending)
      await click(byText('このバックアップを復元', 'ion-button'))
      if (kind === 'leave') {
        await vi.waitFor(() => expect(overlays.confirm).toHaveBeenCalledOnce())
        expect(env.controller.holdStarts?.('restore')).toBeNull()
        host.abort()
        const unlock = env.controller.holdStarts?.('restore')
        expect(unlock).toBeTypeOf('function')
        unlock?.()
        resume(true)
        await settle()
        expect(await env.store.db.sessions.count()).toBe(0)
        return
      }
      if (kind === 'apply') await vi.waitFor(() => expect(env.store.get().settings.appearance).toBe('dark'))
      else
        await vi.waitFor(() =>
          expect(top().textContent).toContain(
            kind === 'success' ? '復元しました' : kind === 'wrong' ? '復旧キーが違う' : '復元を取りやめました',
          ),
        )
      expect(overlays.confirmMessages).toHaveLength(
        kind === 'wrong' ? 0 : kind === 'ai' ? 1 : kind === 'decline' ? 2 : 3,
      )
      if (kind === 'success') {
        expect(overlays.confirmMessages[0]).toContain(row.id)
        expect(overlays.confirmMessages[1]).toContain(row.id)
        expect(overlays.confirmMessages[2]).toContain('ダブルタップで終了：オン')
        expect(overlays.confirmMessages[2]).toContain('ヒントの表示時間：' + settings.display.cueHoldSec + '秒')
        expect(overlays.confirmMessages[2]).toContain('控えめ表示：オフ')
        expect(overlays.confirmMessages[1]).toContain('1件が削除候補')
        expect(env.store.get().sessions?.[0]?.id).toBe(id)
      }
      expect(await env.store.db.sessions.count()).toBe(kind === 'success' || kind === 'apply' ? 1 : 0)
      expect(fetcher).toHaveBeenCalledTimes(2)
      expect(top().querySelectorAll('ion-input')).toHaveLength(kind === 'apply' ? 0 : 1)
    } finally {
      await source.delete()
    }
  },
)
