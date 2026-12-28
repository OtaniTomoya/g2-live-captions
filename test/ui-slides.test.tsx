// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { networkWhitelist, SCRIPT_WORKERS, SLIDE_WORKERS, scriptOrigin, slideSocketUrl } from '../src/providers'
import { $, click, configured, FAKE_LLM_KEY, harness, input, settle, top } from './helpers/ui'

const roots = SLIDE_WORKERS as Set<string>
const site = 'https://slides.invalid'
const url = 'wss://slides.invalid/slides'
const send = vi.fn(),
  close = vi.fn()
const socket = () => Object.assign(new EventTarget(), { send, close, readyState: 1, url })
let ws: ReturnType<typeof socket>
const factory = vi.fn(function SlideSocket() {
  ws = socket()
  return ws
})
const tap = (name: string) => click($('[data-testid="slides-' + name + '"]'))
const receive = async (data: unknown) => {
  ws.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }))
  await settle()
}
beforeEach(() => {
  vi.clearAllMocks()
  roots.add(site)
  vi.stubGlobal('origin', 'https://app.invalid')
  vi.stubGlobal('WebSocket', factory)
})
afterEach(() => {
  roots.clear()
  vi.unstubAllGlobals()
})
async function page() {
  const h = await harness(configured())
  const signal = new AbortController()
  Object.defineProperty(h.env.controller, 'playbackSignal', { value: signal.signal })
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-presentation"]'))
  await settle()
  return { h, signal }
}
async function connect() {
  const p = await page()
  await tap('open')
  await input($('[data-testid="slides-code"]'), '00123456')
  await tap('connect')
  expect(factory).toHaveBeenCalledExactlyOnceWith(url)
  expect(send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: 'join', code: '00123456' }))
  await receive({ type: 'verify', compare: '654321' })
  expect(top().textContent).toContain('654321')
  return p
}
const first = { type: 'observe', page: 1, total: 3, revision: 1, ack: 0, notes: '新しい発表' }
it('does not offer a slide connection in the public build', async () => {
  roots.clear()
  await page()
  expect(top().querySelector('[data-testid="slides-open"]')).toBeNull()
  expect(factory).not.toHaveBeenCalled()
})
it('isolates a single WSS service by hostname', () => {
  expect(networkWhitelist()).toContain('wss://slides.invalid')
  expect(networkWhitelist()).not.toContain(site)
  expect(slideSocketUrl()).toBe(url)
  const other = SCRIPT_WORKERS as Set<string>
  other.add(site + ':8443')
  try {
    expect(slideSocketUrl()).toBeUndefined()
    expect(scriptOrigin()).toBeUndefined()
  } finally {
    other.clear()
  }
  for (const target of [
    'https://app.invalid',
    'https://localhost',
    'https://127.0.0.1',
    'https://bad_host.invalid',
    'https://api.openai.com',
    site + '.',
    site + '/x',
  ]) {
    roots.clear()
    roots.add(target)
    expect(slideSocketUrl()).toBeUndefined()
  }
})
it('discards comparison and ignores stale frames after leaving', async () => {
  const { h } = await connect()
  h.env.nav.selectTab('home')
  await settle()
  expect(close).toHaveBeenCalledOnce()
  await receive({ type: 'ready' })
  await receive(first)
  h.env.nav.selectTab('settings')
  await settle()
  expect(top().textContent).not.toContain(first.notes)
  expect(top().textContent).not.toContain('654321')
})
it('waits for actual movement and reports an interrupted command', async () => {
  await connect()
  await receive({ type: 'ready' })
  await receive(first)
  expect(top().textContent).toContain(first.notes)
  await tap('next')
  expect(send).toHaveBeenCalledTimes(2)
  expect(JSON.parse(send.mock.lastCall![0])).toEqual({ type: 'move', page: 1, revision: 1, delta: 1 })
  ws.dispatchEvent(new Event('close'))
  await settle()
  expect(top().textContent).toContain('操作結果は不明')
  expect(top().textContent).not.toContain(first.notes)
})
it('revokes a socket on background before attaching the lens', async () => {
  const { signal } = await connect()
  await receive({ type: 'ready' })
  await receive(first)
  signal.abort()
  await settle()
  expect(close).toHaveBeenCalledOnce()
  expect(top().textContent).not.toContain(first.notes)
})
it('clears the code on host background even before submission', async () => {
  const { signal } = await page()
  await tap('open')
  await input($('[data-testid="slides-code"]'), '00123456')
  signal.abort()
  await settle()
  expect(($('[data-testid="slides-code"]') as HTMLInputElement).value).toBe('')
})
it('warns on manual disconnect while a movement is outstanding', async () => {
  await connect()
  await receive({ type: 'ready' })
  await receive(first)
  await tap('next')
  await tap('end')
  expect(top().textContent).toContain('操作結果は不明')
})
it('clears comparison on approval before receiving the first slide', async () => {
  await connect()
  await receive({ type: 'ready' })
  expect(top().textContent).not.toContain('654321')
  expect(top().textContent).toContain('最初のスライド')
})
it('warns both screens when unsafe notes cross a pending move', async () => {
  const { h } = await connect()
  const failed = vi.fn()
  h.env.controller.openSlides = () => ({ failed, update: vi.fn(), close: vi.fn() })
  await receive({ type: 'ready' })
  await receive(first)
  await tap('lens')
  await tap('next')
  await receive({ ...first, revision: 2, notes: 'x' + FAKE_LLM_KEY })
  expect(top().textContent).toContain('操作結果は不明')
  expect(failed).toHaveBeenCalledExactlyOnceWith(true)
})
it('starts each new slide at the beginning of its notes', async () => {
  await connect()
  await receive({ type: 'ready' })
  const notes = '発表'.repeat(300)
  await receive({ ...first, notes })
  const label = () => $('ion-label.ion-text-wrap', top())
  const old = label()
  old.scrollTop = 300
  await tap('next')
  expect(label()).toBe(old)
  await receive({ ...first, notes, page: 2, revision: 2, ack: 1 })
  expect(label()).not.toBe(old)
  expect(label().scrollTop || 0).toBe(0)
})
