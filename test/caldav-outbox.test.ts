// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { account, allowed, body, collection, origin, password } from './helpers/caldav'
import { $, click, configured, disabled, harness, settle, top } from './helpers/ui'

const byId = (id: string) => $('[data-testid="' + id + '"]')
const ready = async (id: string) => vi.waitFor(() => expect(disabled(byId(id))).toBe(false))
afterEach(() => {
  allowed.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
async function open(fail: boolean) {
  allowed.add(origin)
  vi.stubGlobal('origin', 'https://app.example.org')
  const h = await harness(configured({ caldav: { origin, generation: account, apiKey: password } }))
  const send = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', send)
  await h.db.caldavEpoch.put({ id: 'current', revision: account })
  await h.db.taskSelections.put({
    service: 'caldav',
    account,
    list: 'work',
    generation: crypto.randomUUID(),
    importStamp: crypto.randomUUID(),
  })
  h.env.nav.selectTab('settings')
  await settle()
  await click(byId('nav-caldav'))
  const local = {
    id: crypto.randomUUID(),
    createdAt: Date.now(),
    title: '確認',
    due: null,
    status: 'open' as const,
    category: '家庭' as const,
    urgent: true,
    revision: 1,
  }
  await h.db.tasks.add(local)
  await ready('dav-outbox')
  await click(byId('dav-outbox'))
  expect(send).not.toHaveBeenCalled()
  send.mockResolvedValueOnce(collection())
  await click(byId('dav-load'))
  await ready('dav-send-0')
  expect(top().textContent).toContain('仕事')
  let raw = ''
  send
    .mockResolvedValueOnce(collection())
    .mockImplementationOnce(async (_, init) => {
      raw = String(init?.body)
      if (fail) throw Error()
      return new Response(null, { status: 201 })
    })
    .mockResolvedValueOnce(collection())
    .mockImplementationOnce(async () => body(raw))
  return { ...h, send, local, raw: () => raw }
}
it.each(['ok', 'lost', 'abandon', 'edit', 'cancel'])('review CalDAV creation %s', async (mode) => {
  const { db, send, local, raw, overlays } = await open(mode !== 'ok')
  if (mode === 'edit') await db.tasks.update(local.id, { revision: 2, title: '変更' })
  if (mode === 'cancel') overlays.confirmAnswers.push(false)
  await click(byId('dav-send-0'))
  const puts = () => send.mock.calls.filter(([, init]) => init?.method === 'PUT')
  if (mode === 'edit' || mode === 'cancel') {
    await ready('dav-load')
    expect(puts()).toHaveLength(0)
    expect((await db.taskSelections.get('caldav'))?.pending).toBeUndefined()
    return
  }
  if (mode !== 'ok') {
    await vi.waitFor(() => expect(top().textContent).toContain('結果を確認できません'))
    if (mode === 'abandon') {
      await click(byId('dav-abandon'))
      await vi.waitFor(() => expect(top().textContent).toContain('解除しました'))
      expect(await db.taskLinks.count()).toBe(0)
      expect(await db.tasks.count()).toBe(1)
      expect(send).toHaveBeenCalledTimes(3)
      return
    }
    send.mockReset()
    send
      .mockResolvedValueOnce(collection())
      .mockResolvedValueOnce(collection())
      .mockResolvedValueOnce(body(raw()))
      .mockResolvedValueOnce(collection())
      .mockResolvedValueOnce(body(raw()))
    await click(byId('dav-load'))
    await ready('dav-send-0')
    await click(byId('dav-send-0'))
  }
  await vi.waitFor(() => expect(top().textContent).toContain(mode === 'ok' ? '作成しました' : '対応付けました'))
  expect(puts()).toHaveLength(mode === 'ok' ? 1 : 0)
  expect(await db.taskLinks.count()).toBe(1)
  expect(raw()).not.toContain('家庭')
})
it.each(['pagehide', 'privacy', 'disconnect', 'selection', 'navigation'])(
  'cancels a late confirmation on %s',
  async (reason) => {
    const { db, send, overlays, env } = await open(false)
    const prompt = vi
      .spyOn(overlays, 'confirm')
      .mockImplementationOnce(
        ({ signal }) =>
          new Promise((resolve) => signal?.addEventListener('abort', () => resolve(true), { once: true })),
      )
    await click(byId('dav-send-0'))
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce())
    if (reason === 'pagehide') window.dispatchEvent(new Event('pagehide'))
    if (reason === 'privacy') await db.deletion.put({ scope: 'privacy', id: crypto.randomUUID() })
    if (reason === 'disconnect') await db.caldavEpoch.put({ id: 'current', revision: null })
    if (reason === 'selection') await db.taskSelections.update('caldav', { generation: crypto.randomUUID() })
    if (reason === 'navigation') env.nav.selectTab('home')
    await vi.waitFor(() => expect(prompt.mock.calls[0]?.[0].signal?.aborted).toBe(true))
    await settle()
    expect(send).toHaveBeenCalledTimes(1)
    expect((await db.taskSelections.get('caldav'))?.pending).toBeUndefined()
  },
)
it('shows the exact CalDAV destination in the preview and approval', async () => {
  const { overlays } = await open(false)
  expect(top().textContent).toContain(origin)
  overlays.confirmAnswers.push(false)
  const prompt = vi.spyOn(overlays, 'confirm')
  await click(byId('dav-send-0'))
  expect(prompt.mock.calls[0]?.[0].message).toContain(origin)
  expect(prompt.mock.calls[0]?.[0].message).not.toContain(password)
})
it('releases an unsent reservation after failed discovery', async () => {
  const { send, db } = await open(false)
  send.mockReset().mockRejectedValueOnce(Error())
  await click(byId('dav-send-0'))
  await ready('dav-load')
  expect(send.mock.calls.map((c) => c[1]?.method)).toEqual(['PROPFIND'])
  expect((await db.taskSelections.get('caldav'))?.pending).toBeUndefined()
  expect(top().textContent).toContain('送信していません')
})
it('distinguishes same-title local tasks by private details without sharing them', async () => {
  const { db, send, local, overlays } = await open(false)
  await db.tasks.add({ ...local, id: crypto.randomUUID(), category: '仕事', urgent: false })
  send.mockReset().mockResolvedValueOnce(collection())
  await click(byId('dav-load'))
  await ready('dav-send-1')
  expect(byId('dav-send-0').textContent).toContain('家庭')
  expect(byId('dav-send-1').textContent).toContain('仕事')
  expect(byId('dav-send-1').textContent).toContain('通常')
  overlays.confirmAnswers.push(false)
  const prompt = vi.spyOn(overlays, 'confirm')
  await click(byId('dav-send-0'))
  expect(prompt.mock.calls[0]?.[0].message).toContain('家庭')
})
