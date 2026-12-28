// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { beforeEach, expect, it, vi } from 'vitest'
import { ARCHIVE_WORKERS } from '../src/providers'
import { ArchiveManager } from '../src/ui/archive-manager'
import { AudioSettings } from '../src/ui/audio-archive'
import { Page } from '../src/ui/common'
import { $, byText, click, harness, input, settle, top } from './helpers/ui'

const origin = 'https://audio.invalid'
const key = 'g2ac_' + 'abcdefghij'.repeat(4) + 'abA'
const fetcher = vi.fn<typeof fetch>()
beforeEach(() => {
  const workers = ARCHIVE_WORKERS as Set<string>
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
async function open() {
  const { env, overlays } = await harness()
  const host = new AbortController()
  Object.assign(env.controller, { playbackSignal: host.signal })
  env.nav.selectTab('settings')
  await settle()
  env.nav.push(
    <Page title="録音">
      <ArchiveManager />
    </Page>,
  )
  await settle()
  await click(byText('保管先を管理', 'ion-button'))
  await input($('ion-input'), key)
  expect(fetcher).not.toHaveBeenCalled()
  return { env, overlays, host }
}
it.each(['host', 'pagehide', 'navigation', 'lock'])('locks during loading on %s', async (kind) => {
  const { env, host } = await open()
  fetcher.mockImplementation(() => new Promise(() => {}))
  await click(byText('一覧を読み込む', 'ion-button'))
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
const listed = () =>
  Response.json({
    revision: crypto.randomUUID(),
    intervals: [
      {
        group: crypto.randomUUID(),
        interval: crypto.randomUUID(),
        created: 1,
        expires: 1000,
        samples: 24000,
        blocks: 1,
        complete: 0,
      },
    ],
  })
it('displays an incomplete remote recording and requires destructive confirmation', async () => {
  const { overlays } = await open()
  fetcher.mockResolvedValueOnce(listed()).mockResolvedValueOnce(new Response(null, { status: 204 }))
  await click(byText('一覧を読み込む', 'ion-button'))
  await vi.waitFor(() => expect(top().textContent).toContain('未完了'))
  expect(top().textContent).toContain('2秒')
  overlays.confirmAnswers.push(false, true)
  await click(byText('保管先から削除', 'ion-button'))
  expect(fetcher).toHaveBeenCalledTimes(1)
  await click(byText('保管先から全件削除', 'ion-button'))
  await vi.waitFor(() => expect(top().textContent).toContain('保管先から削除しました'))
  expect(overlays.confirmMessages.at(-1)).toContain('他の端末')
  expect(top().textContent).not.toContain('未完了')
})
it('clears the list when the key changes', async () => {
  await open()
  fetcher.mockResolvedValueOnce(listed())
  await click(byText('一覧を読み込む', 'ion-button'))
  await vi.waitFor(() => expect(top().textContent).toContain('未完了'))
  await input($('ion-input'), key.replace('g2ac_', 'g2ar_'))
  expect(top().textContent).not.toContain('未完了')
  await click(byText('一覧を読み込む', 'ion-button'))
  expect(top().textContent).toContain('復号キーは使えません')
  expect(fetcher).toHaveBeenCalledTimes(1)
})
it('warns about pending removals before local reset without contacting the service', async () => {
  const { env, db, overlays } = await harness()
  await db.recordingRemovals.add({ group: crypto.randomUUID(), origin })
  env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-data"]'))
  overlays.confirmAnswers.push(false)
  await click($('[data-testid="delete-all"]'))
  await vi.waitFor(() => expect(overlays.confirmMessages.at(-1)).toContain('削除待ちが1件'))
  expect(overlays.confirmMessages.at(-1)).toContain('クラウドの録音は残ります')
  expect(await db.recordingRemovals.count()).toBe(1)
  expect(fetcher).not.toHaveBeenCalled()
})
it('allows confirmed wipe even on an empty revision', async () => {
  const { overlays } = await open()
  const revision = crypto.randomUUID()
  fetcher
    .mockResolvedValueOnce(Response.json({ revision, intervals: [] }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  await click(byText('一覧を読み込む', 'ion-button'))
  await vi.waitFor(() => expect(top().textContent).toContain('保管先に録音はありません'))
  overlays.confirmAnswers.push(true)
  await click(byText('保管先から全件削除', 'ion-button'))
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2))
  expect(JSON.parse(new Headers(fetcher.mock.calls[1]?.[1]?.headers).get('x-archive-command')!)).toEqual({
    op: 'wipe',
    revision,
  })
})
it('explains the request limit', async () => {
  await open()
  fetcher.mockResolvedValueOnce(new Response(null, { status: 429 }))
  await click(byText('一覧を読み込む', 'ion-button'))
  await vi.waitFor(() => expect(top().textContent).toContain('利用回数の上限'))
})
it('locks and aborts requests when another page covers the manager within settings', async () => {
  const { env } = await open()
  fetcher.mockImplementation(() => new Promise(() => {}))
  await click(byText('一覧を読み込む', 'ion-button'))
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
  const page = top()
  env.nav.push(
    <Page title="天気">
      <span>地域</span>
    </Page>,
  )
  page.dispatchEvent(new Event('ionViewWillLeave'))
  await settle()
  expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  env.nav.pop()
  await settle()
  expect(top()).toBe(page)
  expect(top().querySelector('ion-input')).toBeNull()
})
it.each(['host', 'covered'])('warns before storing an incomplete plaintext copy and cancels on %s', async (kind) => {
  const { host, overlays, env } = await open()
  fetcher.mockResolvedValueOnce(listed()).mockImplementation(() => new Promise(() => {}))
  await click(byText('一覧を読み込む', 'ion-button'))
  await vi.waitFor(() => expect(top().textContent).toContain('未完了'))
  const secret = 'g2ar_' + 'bcdefghijk'.repeat(4) + 'abA'
  await input($('ion-input[label="復元用の復号キー"]'), secret)
  overlays.confirmAnswers.push(false, true)
  await click(byText('この区間を復元', 'ion-button'))
  expect(overlays.confirmMessages.at(-1)).toContain('未完了')
  expect(overlays.confirmMessages.at(-1)).toContain('暗号化を解除')
  expect(fetcher).toHaveBeenCalledTimes(1)
  await click(byText('この区間を復元', 'ion-button'))
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2))
  expect(JSON.stringify([...new Headers(fetcher.mock.calls[1]?.[1]?.headers)])).not.toContain(secret)
  const page = top()
  if (kind === 'covered') {
    env.nav.push(
      <Page title="天気">
        <span>地域</span>
      </Page>,
    )
    page.dispatchEvent(new Event('ionViewWillLeave'))
  } else host.abort()
  await vi.waitFor(() => expect(fetcher.mock.calls[1]?.[1]?.signal?.aborted).toBe(true))
  await vi.waitFor(async () => expect(await env.store.db.audioInfo.count()).toBe(0))
  if (kind === 'covered') env.nav.pop()
  await settle()
  expect(top()).toBe(page)
  expect(top().querySelector('ion-input')).toBeNull()
  if (kind === 'covered') {
    await click(byText('保管先を管理', 'ion-button'))
    await click(byText('一覧を読み込む', 'ion-button'))
    expect(top().textContent).toContain('認証キーを確認してください')
    expect(fetcher).toHaveBeenCalledTimes(2)
  }
})
it('only exposes verified copies for playback and lets users discard interrupted reservations', async () => {
  const { env, db, overlays } = await harness()
  const sessionId = 'restored-' + crypto.randomUUID()
  const recovery = { origin, remote: crypto.randomUUID(), created: 1, ready: false }
  await db.audioInfo.add({ sessionId, recovery, intervals: [], samples: 2 })
  env.nav.selectTab('settings')
  await settle()
  env.nav.push(<AudioSettings />)
  await vi.waitFor(() => expect(top().textContent).toContain('復元中または中断'))
  expect(top().querySelector('audio')).toBeNull()
  overlays.confirmAnswers.push(true)
  await click(byText('音声を削除', 'ion-button'))
  await vi.waitFor(async () => expect(await db.audioInfo.count()).toBe(0))
  await db.audioInfo.add({
    sessionId,
    recovery: { ...recovery, ready: true },
    intervals: [
      { sessionId, consentAt: null, samples: 2, first: 0, count: 1, interval: crypto.randomUUID(), complete: false },
    ],
    samples: 2,
  })
  await vi.waitFor(() => expect(top().querySelector('audio')).not.toBeNull())
  expect(top().textContent).toContain('復元した音声')
  expect(top().textContent).toContain('途中まで')
  expect(fetcher).not.toHaveBeenCalled()
})
it('keeps one prepared recording and leaves it alone when an unrelated recording is removed', async () => {
  const { env, db } = await harness()
  const revoke = vi.spyOn(URL, 'revokeObjectURL')
  try {
    for (const created of [1, 2, 3]) {
      const sessionId = 'restored-' + crypto.randomUUID()
      const interval = crypto.randomUUID()
      await db.audioInfo.add({
        sessionId,
        recovery: { origin, remote: interval, created, ready: true },
        samples: 2,
        intervals: [{ sessionId, interval, consentAt: null, first: 0, count: 1, samples: 2, complete: true }],
      })
      await db.audioChunks.add({ sessionId, seq: 0, interval, at: 1, pcm: Int16Array.of(5, 2) })
    }
    env.nav.selectTab('settings')
    await settle()
    env.nav.push(<AudioSettings />)
    await vi.waitFor(() => expect(top().querySelectorAll('audio')).toHaveLength(3))
    const players = top().querySelectorAll('audio')
    const prepare = [...top().querySelectorAll<HTMLElement>('ion-button')].filter((el) =>
      el.textContent?.includes('0〜1秒'),
    )
    await click(prepare[0]!)
    await vi.waitFor(() => expect(players[0]?.src).toMatch(/^blob:/))
    const first = players[0]!.src
    await click(prepare[1]!)
    await vi.waitFor(() => expect(players[1]?.src).toMatch(/^blob:/))
    const second = players[1]!.src
    expect.soft(revoke).toHaveBeenCalledWith(first)
    const oldest = (await db.audioInfo.toArray()).find((r) => r.recovery?.created === 1)!
    await db.audioInfo.delete(oldest.sessionId)
    await vi.waitFor(() => expect(top().querySelectorAll('audio')).toHaveLength(2))
    expect(revoke).not.toHaveBeenCalledWith(second)
    expect(players[1]?.src).toBe(second)
  } finally {
    revoke.mockRestore()
  }
})

import { newRecoverySecret } from '../src/audio/archive-cipher'
import { LivePage } from '../src/ui/live'

it('§179 requires both separate credentials and confirmation for this microphone', async () => {
  const { env, overlays, controller } = await harness()
  await controller.startSession({ modeId: 'conversation', mic: 'phone' })
  const live = { ...controller.getState().live!, audioConsent: 'current' }
  const start = vi.fn(async () => true)
  const state = controller.getState()
  Object.assign(controller, { beginCloudArchive: start, getState: () => ({ ...state, live }) })
  env.nav.push(<LivePage />)
  await settle()
  expect(byText('端末とクラウドに録音する', 'ion-button').closest('ion-footer')).toBeTruthy()
  await click(byText('端末とクラウドに録音する', 'ion-button'))
  await input($('ion-input[label="保管先の認証キー"]'), key)
  await input($('ion-input[label="復号キー"]'), key.replace('g2ac_', 'g2ar_'))
  await click(byText('録音と転送の確認へ', 'ion-button'))
  expect(start).not.toHaveBeenCalled()
  expect(overlays.confirmMessages).toHaveLength(0)
  const secret = newRecoverySecret()
  await input($('ion-input[label="復号キー"]'), secret)
  overlays.confirmAnswers.push(false, true)
  await click(byText('録音と転送の確認へ', 'ion-button'))
  expect(start).not.toHaveBeenCalled()
  expect(overlays.confirmMessages.at(-1)).toContain(origin)
  expect(overlays.confirmMessages.at(-1)).toContain('スマホ')
  expect(overlays.confirmMessages.at(-1)).not.toContain(secret)
  expect(fetcher).not.toHaveBeenCalled()
  expect(overlays.confirmMessages.at(-1)).toContain('合計2時間')
  expect(top().querySelector('[data-recording-form]')).toBeNull()
  await click(byText('端末とクラウドに録音する', 'ion-button'))
  expect($('ion-input[label="復号キー"]').closest('ion-content')).toBeTruthy()
  await input($('ion-input[label="保管先の認証キー"]'), key)
  await input($('ion-input[label="復号キー"]'), secret)
  await click(byText('録音と転送の確認へ', 'ion-button'))
  expect(start).toHaveBeenCalledWith(
    'current',
    { service: { origin, apiKey: key }, days: 1, secret },
    expect.any(AbortSignal),
  )
})
it.each(['leave', 'background', 'cancel'])('§179 rechecks generated secret and removes it on %s', async (boundary) => {
  const { env, overlays, controller } = await harness()
  await controller.startSession({ modeId: 'conversation', mic: 'phone' })
  const live = { ...controller.getState().live!, audioConsent: 'current' }
  const start = vi.fn(async () => true)
  const state = controller.getState()
  Object.assign(controller, { beginCloudArchive: start, getState: () => ({ ...state, live }) })
  env.nav.push(<LivePage />)
  await settle()
  await click(byText('端末とクラウドに録音する', 'ion-button'))
  await input($('ion-input[label="保管先の認証キー"]'), key)
  await click(byText('復号キーを作成して表示', 'ion-button'))
  const generated = top().textContent?.match(/g2ar_[a-zA-Z0-9_-]{43}/)?.[0]
  expect(generated).toBeTruthy()
  await input($('ion-input[label="控えた復号キーを再入力"]'), newRecoverySecret())
  await click(byText('録音と転送の確認へ', 'ion-button'))
  expect(overlays.confirmMessages).toHaveLength(0)
  await input($('ion-input[label="控えた復号キーを再入力"]'), generated!)
  if (boundary === 'leave') top().dispatchEvent(new Event('ionViewWillLeave'))
  if (boundary === 'background') window.dispatchEvent(new Event('pagehide'))
  if (boundary === 'cancel') await click(byText('取り消す', 'ion-button'))
  await settle()
  expect(top().textContent).not.toContain(generated)
  expect(top().querySelector('[data-recording-form]')).toBeNull()
  expect(fetcher).not.toHaveBeenCalled()
  expect(start).not.toHaveBeenCalled()
})
