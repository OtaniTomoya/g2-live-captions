// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { createHash } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { account, allowed, body, collection, entry, origin, password, xml } from './helpers/caldav'
import { $, click, configured, disabled, harness, settle, top } from './helpers/ui'

const byId = (id: string) => $('[data-testid="' + id + '"]')
const ready = async (id: string) => vi.waitFor(() => expect(disabled(byId(id))).toBe(false))
afterEach(() => {
  allowed.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
async function open(mode: string) {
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
  const target = (await h.db.taskSelections.get('caldav'))!
  const baseline = { title: '確認', due: null, done: false }
  await h.db.taskLinks.put({
    generation: target.generation,
    local: local.id,
    remote: hash(JSON.stringify(['work', 'a.ics', 'abc'])),
    version: hash('"v1"'),
    baseline,
    revision: 1,
    stamp: crypto.randomUUID(),
  })
  if (!mode.startsWith('delete')) await h.db.tasks.update(local.id, { revision: 2, title: '端末編集' })
  await ready('dav-linked')
  await click(byId('dav-linked'))
  await ready('dav-compare-0')
  expect(send).not.toHaveBeenCalled()
  send.mockResolvedValueOnce(collection()).mockResolvedValueOnce(collection()).mockResolvedValueOnce(xml(entry()))
  await click(byId('dav-compare-0'))
  const button = mode.startsWith('delete') ? 'dav-delete' : 'dav-update'
  await ready(button)
  expect(top().textContent).toContain('仕事')
  expect(top().textContent).not.toMatch(/非表示|a\.ics|v1/)
  return { ...h, button, local, send }
}
const hash = (v: string) => createHash('sha256').update(v).digest('hex')
it.each(['update', 'delete', 'deleteCancel', 'delete404', 'lost', 'local', 'background'])(
  'linked screen %s',
  async (mode) => {
    const { send, button, db, local, overlays } = await open(mode)
    let raw = ''
    send
      .mockResolvedValueOnce(collection())
      .mockResolvedValueOnce(xml(entry()))
      .mockResolvedValueOnce(collection())
      .mockResolvedValueOnce(body())
      .mockResolvedValueOnce(collection())
      .mockImplementationOnce(async (_, init) => {
        raw = String(init?.body)
        if (mode === 'lost') throw Error()
        return new Response(null, { status: mode === 'delete404' ? 404 : 204 })
      })
      .mockResolvedValueOnce(collection())
      .mockImplementationOnce(async () => body(raw, '"v2"'))
    if (mode === 'deleteCancel') overlays.confirmAnswers.push(false)
    if (mode === 'local') await db.tasks.update(local.id, { revision: 3, urgent: false })
    if (mode === 'background') {
      const prompt = vi
        .spyOn(overlays, 'confirm')
        .mockImplementationOnce(
          ({ signal }) =>
            new Promise((resolve) => signal?.addEventListener('abort', () => resolve(true), { once: true })),
        )
      await click(byId(button))
      await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce())
      window.dispatchEvent(new Event('pagehide'))
      await settle()
      expect(send).toHaveBeenCalledTimes(3)
      return
    }
    await click(byId(button))
    if (mode === 'deleteCancel') {
      await ready(button)
      expect(send).toHaveBeenCalledTimes(3)
      return
    }
    await vi.waitFor(
      () =>
        expect(top().textContent).toContain(
          mode === 'delete' ? '両方から削除しました' : mode === 'update' ? '変更結果を確認しました' : '照合できません',
        ),
      { timeout: 4000 },
    )
    expect(await db.tasks.count()).toBe(mode === 'delete' ? 0 : 1)
    if (mode === 'local') expect(send).toHaveBeenCalledTimes(3)
    if (mode === 'delete404' || mode === 'lost') expect((await db.taskLinks.get(local.id))?.write).toBeDefined()
    if (mode === 'lost') {
      await db.tasks.update(local.id, { revision: 3, urgent: false })
      await vi.waitFor(() => expect(top().textContent).toContain('端末で編集'))
      expect(top().querySelector('[data-testid=dav-compare-0]')).toBeNull()
      await db.tasks.update(local.id, { revision: 4, status: 'dismissed' })
      await vi.waitFor(() => expect(top().textContent).toContain('未確認の操作'))
      await click(byId('dav-release-0'))
      await vi.waitFor(async () => expect((await db.taskLinks.get(local.id))?.write).toBeUndefined())
      expect(overlays.confirmMessages.at(-1)).not.toContain('端末編集')
    }
    if (mode === 'update') expect(raw).toContain('SUMMARY:端末編集')
  },
)
