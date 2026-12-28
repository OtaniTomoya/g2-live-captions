import { expect, it, vi } from 'vitest'
import { bindScreen, type ScreenTarget } from '../browser-extension/capture'

const source: ScreenTarget = {
  tabId: 3,
  windowId: 12,
  focused: true,
  active: true,
  incognito: false,
  url: 'https://example.invalid/slides#1',
  pending: false,
  split: false,
  status: 'complete',
}
const changes: Partial<ScreenTarget>[] = [
  { windowId: 13 },
  { tabId: 7 },
  { focused: false },
  { active: false },
  { incognito: true },
  { pending: true },
  { split: true },
  { status: 'loading' },
  { url: source.url + '2' },
]
it.each([
  'chrome://settings',
  'edge://settings',
  'about:blank',
  'data:text/html,example',
  'file:///example.html',
  'chrome-extension://sample',
  'http://example.invalid',
  'https://a:b@example.invalid',
  'https://chromewebstore.google.com/detail/test',
  'https://microsoftedge.microsoft.com/addons/detail/demo',
  '',
])('blocks capture before reading pixels on %s', async (url) => {
  const capture = vi.fn()
  const target = bindScreen(async () => ({ ...source, url }))
  await expect(target.prepare(capture, vi.fn())).rejects.toThrow()
  expect(capture).not.toHaveBeenCalled()
})
it.each(changes.flatMap((change) => ['capture', 'prepare', 'preview', 'seal'].map((phase) => ({ change, phase }))))(
  'invalidates %# during $phase',
  async ({ change, phase }) => {
    let current = source
    const target = bindScreen(async () => current)
    const switchAt = (point: string) => {
      if (phase === point) current = { ...source, ...change }
    }
    const capture = vi.fn(async (windowId: number) => {
      switchAt('capture')
      return 'synthetic'
    })
    const prepare = async () => {
      switchAt('prepare')
      return new Uint8Array([1, 2, 3]).buffer
    }
    const pending = target.prepare(capture, prepare)
    if (phase === 'capture' || phase === 'prepare') await expect(pending).rejects.toThrow()
    else {
      const preview = await pending
      switchAt('preview')
      const approval = preview.confirm()
      if (phase === 'preview') await expect(approval).rejects.toThrow()
      else {
        const transfer = await approval
        switchAt('seal')
        expect(await transfer.allowed()).toBe(false)
      }
    }
    expect(capture.mock.calls[0]?.[0]).toBe(source.windowId)
    expect(capture).toHaveBeenCalledOnce()
  },
)
it('does not accept a restored tab after a switch during capture', async () => {
  const target = bindScreen(async () => source)
  const prepare = vi.fn()
  await expect(
    target.prepare(async () => {
      target.revoke()
      return 'synthetic'
    }, prepare),
  ).rejects.toThrow()
  expect(prepare).not.toHaveBeenCalled()
})
it('accepts only one approval of the exact prepared bytes', async () => {
  const target = bindScreen(async () => source)
  const bytes = Uint8Array.of(1, 2, 3).buffer
  const capture = vi.fn(async () => 'synthetic')
  const preview = await target.prepare(capture, async () => bytes)
  const approved = preview.confirm()
  await expect(preview.confirm()).rejects.toThrow()
  const transfer = await approved
  expect(transfer.bytes).toEqual(bytes)
  expect(await transfer.allowed()).toBe(true)
  target.revoke()
  expect(await transfer.allowed()).toBe(false)
  expect(capture).toHaveBeenCalledOnce()
})
