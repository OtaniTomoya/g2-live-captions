// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { loadSettings } from '../src/config'
import { SEARXNG_ORIGINS } from '../src/providers'
import { testQuery } from '../src/search'
import { $, click, configured, disabled, harness, input, ion, settle, top } from './helpers/ui'

const field = (name: string) => $(`[data-field="search${name}"]`)
const save = () => $('[data-testid="search-save"]')
const check = () => $('[data-test-search="tavily"]')
async function page(settings = configured()) {
  const h = await harness(settings)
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
  expect(document.querySelector('[data-field="searchOrigin"]')).toBeNull()
  expect(top().textContent).toContain('このビルドでは SearXNG は使えません')
  expect(disabled(field('Backup'))).toBe(true)
  await input(field('Daily'), '0')
  expect(disabled(save())).toBe(true)
  await input(field('Daily'), '4')
  await click(save())
  expect((await loadSettings(h.kv)).search.tavily.apiKey).toBe('search-fixture')
  await ion(field('Remove'), 'ionChange', { checked: true })
  expect(top().textContent).toContain('キーを削除するには、ウェブ検索をオフにしてください。')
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
  await vi.waitFor(() => expect(top().textContent).toContain('検索結果は0件'))
  expect(send).toHaveBeenCalledOnce()
  expect(JSON.parse(send.mock.calls[0]![1].body)).toEqual({ query: testQuery, search_depth: 'basic', max_results: 5 })
  expect((await h.db.usage.toArray())[0]?.searchCalls).toBe(1)
  await h.store.deleteAll()
  expect((await loadSettings(h.kv)).search.tavily.apiKey).toBe('')
  expect(await h.db.usage.count()).toBe(0)
})
it.each(['tab', 'exit', 'disable', 'back', 'pagehide'] as const)(
  'aborts a test on %s and ignores late results',
  async (reason) => {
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
    if (reason === 'pagehide') window.dispatchEvent(new Event('pagehide'))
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
    expect(document.body.textContent).not.toContain('検索結果は0件')
  },
)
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
it('selects a packaged SearXNG origin and points to JSON permissions on refusal', async () => {
  const host = 'https://search.example.invalid'
  const allowed = SEARXNG_ORIGINS as Set<string>
  allowed.add(host)
  try {
    const h = await page()
    await ion(field('Primary'), 'ionChange', { value: 'searxng' })
    await ion(field('Enabled'), 'ionChange', { checked: true })
    expect(top().textContent).toContain('アドレスを選んで')
    await ion(field('Origin'), 'ionChange', { value: 'https://elsewhere.invalid' })
    expect(disabled(save())).toBe(true)
    await ion(field('Origin'), 'ionChange', { value: host })
    await click(save())
    expect((await loadSettings(h.kv)).search.searxng).toBe(host)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 403 })))
    await click($('[data-test-search="searxng"]'))
    await vi.waitFor(() => expect(top().textContent).toContain('JSON形式の許可'))
  } finally {
    allowed.delete(host)
  }
})
it('guides a user whose old private build selected a now unavailable server', async () => {
  const settings = configured()
  settings.search = { ...settings.search, primary: 'searxng', enabled: true, searxng: 'https://removed.invalid' }
  const h = await page(settings)
  expect(h.store.get().settings.search.enabled).toBe(false)
  await ion(field('Enabled'), 'ionChange', { checked: true })
  expect(top().textContent).toContain('検索先を Tavily に変更')
  await ion(field('Primary'), 'ionChange', { value: 'tavily' })
  expect(top().textContent).toContain('APIキーを入力')
  expect(top().textContent).not.toContain('削除するには')
  await input(field('Key'), 'search-fixture')
  expect(disabled(save())).toBe(false)
})
it('requires separate portrait consent and clears it when disabling search', async () => {
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  const h = await enable()
  expect((await loadSettings(h.kv)).search.portraits).toBe(false)
  expect(top().textContent).toContain('Wikimedia')
  await ion(field('Portraits'), 'ionChange', { checked: true })
  await click(save())
  expect((await loadSettings(h.kv)).search.portraits).toBe(true)
  await ion(field('Enabled'), 'ionChange', { checked: false })
  await click(save())
  expect((await loadSettings(h.kv)).search.portraits).toBe(false)
  expect(send).not.toHaveBeenCalled()
})
