// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { redact, withoutKeys } from '../src/config'
import { SCRIPT_WORKERS } from '../src/providers'
import { $, click, configured, harness, input, settle, top } from './helpers/ui'

const workers = SCRIPT_WORKERS as Set<string>
const origin = 'https://transfer.invalid'
const service = { origin, apiKey: 'g2sc_' + 's'.repeat(43) }
const endpoint = origin + '/agent/script'
const tag = '"' + crypto.randomUUID() + '"'
const body = '# 導入\n<img src="https://example.invalid/picture">\n# 結び'
const sent = vi.fn<typeof fetch>()
const ctl = (id: string) => $('[data-testid="script-' + id + '"]')
const tap = (id: string) => click(ctl(id))
const draft = () => (ctl('body') as HTMLTextAreaElement).value
const ok = () => new Response(body, { headers: { ETag: tag, 'Content-Type': 'text/markdown; charset=utf-8' } })
beforeEach(() => {
  workers.add(origin)
  vi.stubGlobal('origin', 'https://phone.invalid')
  vi.stubGlobal('fetch', sent.mockReset())
})
afterEach(() => {
  workers.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
async function page(saved = true) {
  const h = await harness(configured({ scriptService: saved ? service : null }))
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-presentation"]'))
  await vi.waitFor(() => expect(top().textContent).toContain('台本を保存'))
  return h
}
it('keeps the standard build local', async () => {
  workers.clear()
  await page(false)
  expect(top().querySelector('[data-testid="script-key"]')).toBeNull()
  expect(sent).not.toHaveBeenCalled()
})
it('saves and removes a dedicated key without contacting the service', async () => {
  const h = await page(false)
  await input(ctl('key'), service.apiKey)
  await tap('key-save')
  await vi.waitFor(() => expect(h.store.get().settings.scriptService).toEqual(service))
  expect(withoutKeys(h.store.get().settings).scriptService).toBeNull()
  expect(redact(service.apiKey, h.store.get().settings)).toBe('***')
  expect(top().textContent).not.toContain(service.apiKey)
  await tap('key-remove')
  await vi.waitFor(() => expect(h.store.get().settings.scriptService).toBeNull())
  expect(sent).not.toHaveBeenCalled()
})
it('previews plain text and asks before discarding edits, without saving automatically', async () => {
  const h = await page()
  await input(ctl('body'), '編集中')
  sent.mockResolvedValueOnce(ok())
  await tap('fetch')
  await vi.waitFor(() => expect(ctl('preview').textContent).toContain(body))
  expect(ctl('preview').querySelector('img')).toBeNull()
  expect(draft()).toBe('編集中')
  expect(sent).toHaveBeenCalledExactlyOnceWith(
    endpoint,
    expect.objectContaining({
      method: 'GET',
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      headers: expect.objectContaining({ 'x-license-key': service.apiKey }),
    }),
  )
  expect(sent.mock.calls[0]?.[1]?.body).toBeUndefined()
  h.overlays.confirmAnswers.push(false, true)
  await tap('apply')
  expect(draft()).toBe('編集中')
  await tap('apply')
  await vi.waitFor(() => expect(draft()).toBe(body))
  expect(await h.db.script.count()).toBe(0)
  await tap('save')
  await vi.waitFor(async () => expect((await h.db.script.get('latest'))?.body).toBe(body))
  expect(sent).toHaveBeenCalledOnce()
})
it('protects a newer server version and the local draft on conflict', async () => {
  const h = await page()
  await input(ctl('body'), '下書き')
  sent.mockResolvedValueOnce(ok()).mockResolvedValueOnce(new Response(null, { status: 412 }))
  await tap('fetch')
  await vi.waitFor(() => expect(ctl('preview').textContent).toContain(body))
  h.overlays.confirmAnswers.push(false, true)
  await tap('remote-delete')
  expect(sent).toHaveBeenCalledOnce()
  await tap('remote-delete')
  await vi.waitFor(() => expect(top().textContent).toContain('取得し直し'))
  expect(sent).toHaveBeenCalledTimes(2)
  expect(sent).toHaveBeenLastCalledWith(
    endpoint,
    expect.objectContaining({
      method: 'DELETE',
      headers: expect.objectContaining({ 'If-Match': tag, 'x-license-key': service.apiKey }),
    }),
  )
  expect(draft()).toBe('下書き')
})
it.each(['tab', 'hide', 'page', 'key'])('discards pending previews on %s', async (why) => {
  const h = await page()
  await input(ctl('body'), '保持')
  let release!: () => void
  sent.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => resolve(ok())
      }),
  )
  await tap('fetch')
  await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce())
  await tap('fetch')
  expect(sent).toHaveBeenCalledOnce()
  const signal = sent.mock.calls[0]![1]!.signal!
  if (why === 'tab') h.env.nav.selectTab('home')
  if (why === 'hide') window.dispatchEvent(new Event('pagehide'))
  if (why === 'page') top().dispatchEvent(new Event('ionViewWillLeave'))
  if (why === 'key') await h.store.update((s) => ({ ...s, scriptService: null }))
  await vi.waitFor(() => expect(signal.aborted).toBe(true))
  release()
  if (why === 'tab') h.env.nav.selectTab('settings')
  if (why === 'hide') window.dispatchEvent(new Event('pageshow'))
  await settle()
  expect(draft()).toBe('保持')
  expect(top().querySelector('[data-testid="script-preview"]')).toBeNull()
})
it('never applies a preview after a local revision changes during confirmation', async () => {
  const h = await page()
  await input(ctl('body'), '未保存')
  sent.mockResolvedValueOnce(ok())
  await tap('fetch')
  await vi.waitFor(() => expect(ctl('preview').textContent).toContain(body))
  vi.spyOn(h.env.overlays, 'confirm').mockImplementationOnce(async () => {
    await h.db.script.put({ id: 'latest', revision: crypto.randomUUID(), body: '他の編集' })
    return true
  })
  await tap('apply')
  await vi.waitFor(() => expect(top().textContent).toContain('保存済みの台本が変わりました'))
  expect(draft()).toBe('未保存')
  expect((await h.db.script.get('latest'))?.body).toBe('他の編集')
})
it.each(['revision', 'generation'])(
  'does not dispatch DELETE when the local %s changes during confirmation',
  async (change) => {
    const h = await page()
    sent.mockResolvedValueOnce(ok()).mockResolvedValueOnce(new Response(null, { status: 204 }))
    await tap('fetch')
    await vi.waitFor(() => expect(ctl('preview').textContent).toContain(body))
    vi.spyOn(h.env.overlays, 'confirm').mockImplementationOnce(async () => {
      if (change === 'revision') await h.db.script.put({ id: 'latest', revision: crypto.randomUUID() })
      else await h.db.noteEpoch.put({ id: 'current', token: crypto.randomUUID() })
      return true
    })
    await tap('remote-delete')
    await vi.waitFor(() => expect(top().querySelector('[data-testid="script-preview"]')).toBeNull())
    expect(sent).toHaveBeenCalledOnce()
  },
)
