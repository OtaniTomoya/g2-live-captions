// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { loadSettings } from '../src/config'
import { testQuery } from '../src/search'
import { $, click, disabled, harness, input, ion, settle, top } from './helpers/ui'

const field = (name: string) => $(`[data-field="search${name}"]`)
const save = () => $('[data-testid="search-save"]')
const check = () => $('[data-test-search="tavily"]')
async function page() {
  const h = await harness()
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-search"]'))
  return h
}
async function enable() {
  const h = await page()
  await ion(field('Enabled'), 'ionChange', { checked: true })
  expect(disabled(save())).toBe(true)
  await input(field('Key'), 'search-fixture')
  await click(save())
  return h
}
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
it('validates destinations and limits, keeps the saved key out of the form, and removes it explicitly', async () => {
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  const h = await enable()
  expect((await loadSettings(h.kv)).search.enabled).toBe(true)
  expect(top().innerHTML).not.toContain('search-fixture')
  expect((field('Key') as HTMLInputElement).value).toBe('')
  await input(field('Origin'), 'https://unlisted.invalid')
  expect(disabled(save())).toBe(true)
  await input(field('Origin'), '')
  await input(field('Daily'), '0')
  expect(disabled(save())).toBe(true)
  await input(field('Daily'), '4')
  await click(save())
  expect((await loadSettings(h.kv)).search.tavily.apiKey).toBe('search-fixture')
  await ion(field('Remove'), 'ionChange', { checked: true })
  expect(disabled(save())).toBe(true)
  await ion(field('Enabled'), 'ionChange', { checked: false })
  await click(save())
  expect((await loadSettings(h.kv)).search.tavily.apiKey).toBe('')
  expect(send).not.toHaveBeenCalled()
})
it('only sends a disclosed fixed term and clears search data with all data', async () => {
  const send = vi.fn().mockResolvedValue(new Response('{"results":[]}'))
  vi.stubGlobal('fetch', send)
  const h = await enable()
  expect(top().textContent).toContain(testQuery)
  await click(check())
  await vi.waitFor(() => expect(top().textContent).toContain('接続できました'))
  expect(send).toHaveBeenCalledOnce()
  expect(JSON.parse(send.mock.calls[0]![1].body)).toEqual({ query: testQuery, search_depth: 'basic', max_results: 5 })
  expect((await h.db.usage.toArray())[0]?.searchCalls).toBe(1)
  await h.store.deleteAll()
  expect((await loadSettings(h.kv)).search.tavily.apiKey).toBe('')
  expect(await h.db.usage.count()).toBe(0)
})
it.each(['tab', 'exit', 'disable', 'back'] as const)('aborts a test on %s and ignores late results', async (reason) => {
  const h = await enable()
  const exit = new AbortController()
  Object.defineProperty(h.controller, 'historySignal', { value: exit.signal })
  let resolve!: (r: Response) => void
  const pending = new Promise<Response>((done) => {
    resolve = done
  })
  const send = vi.fn().mockReturnValue(pending)
  vi.stubGlobal('fetch', send)
  await click(check())
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
  if (reason === 'exit') exit.abort()
  if (reason === 'tab') h.env.nav.selectTab('home')
  if (reason === 'back') h.env.nav.pop()
  if (reason === 'disable') {
    await ion(field('Enabled'), 'ionChange', { checked: false })
    await click(save())
  }
  await settle()
  expect(send.mock.calls[0]![1].signal.aborted).toBe(true)
  resolve(new Response('{"results":[]}'))
  await settle()
  if (reason === 'disable') expect(top().textContent).toContain('検索設定を保存しました')
  expect(document.body.textContent).not.toContain('Tavily に接続できました')
})
it('does not overwrite newer saved destinations', async () => {
  const h = await enable()
  await h.store.update((s) => ({ ...s, search: { ...s.search, enabled: false } }))
  await click(check())
  expect(top().textContent).toContain('開き直して')
  await input(field('Daily'), '5')
  await click(save())
  expect(top().textContent).toContain('保存できませんでした')
  expect((await loadSettings(h.kv)).search.enabled).toBe(false)
})
