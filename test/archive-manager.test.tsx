// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { beforeEach, expect, it, vi } from 'vitest'
import { ARCHIVE_WORKERS } from '../src/providers'
import { ArchiveManager } from '../src/ui/archive-manager'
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
