// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import { browserChannel } from '../src/browser-channel'
import { preparePhoto } from '../src/chat-photo'
import { jpeg } from './browser-jpeg'

vi.mock('../src/browser-channel', () => ({ browserChannel: vi.fn() }))
vi.mock('../src/chat-photo', () => ({ preparePhoto: vi.fn() }))
afterEach(() => {
  window.dispatchEvent(new Event('pagehide'))
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.resetModules()
  vi.clearAllMocks()
  document.body.replaceChildren()
})
const get = (id: string) => document.getElementById(id) as HTMLButtonElement

import { captureTabAudio } from '../browser-extension/tab-audio'

vi.mock('../browser-extension/tab-audio', () => ({ captureTabAudio: vi.fn() }))
async function panel(mail = false, voice = false) {
  const page = readFileSync('browser-extension/index.html', 'utf8')
  document.body.innerHTML = page.slice(page.indexOf('<main>'), page.indexOf('</main>') + 7)
  const change = { addListener: vi.fn() }
  const activated = { addListener: vi.fn() }
  const data = 'data:image/jpeg;base64,' + btoa(String.fromCharCode(...new Uint8Array(jpeg())))
  const captureVisibleTab = vi.fn(async () => data)
  const query = vi.fn(async () => [
    { windowId: 1, id: 2, active: true, incognito: false, url: 'https://page.invalid', status: 'complete' },
  ])
  vi.stubGlobal('chrome', {
    windows: { getCurrent: async () => ({ id: 1, focused: true }), onFocusChanged: change },
    tabs: {
      captureVisibleTab,
      query,
      onActivated: activated,
      onUpdated: change,
      onRemoved: change,
      onDetached: change,
      onReplaced: change,
      onMoved: change,
    },
  })
  vi.stubGlobal('__BROWSER_AUDIO__', voice)
  vi.stubGlobal('__BROWSER_EMAIL__', mail)
  vi.stubGlobal('__BROWSER_RELAY__', 'wss://relay.invalid/browser')
  vi.stubGlobal('WebSocket', vi.fn(class {}))
  vi.mocked(preparePhoto).mockResolvedValue(data)
  const send = vi.fn(() => true),
    approve = vi.fn()
  const close = vi.fn(() => report({ kind: 'ended', uncertain: false }))
  vi.mocked(browserChannel).mockReturnValue({
    send,
    approve,
    close,
    invite: vi.fn(),
    audio: vi.fn(),
    signal: new AbortController().signal,
  })
  const report: Parameters<typeof browserChannel>[4] = (state) => vi.mocked(browserChannel).mock.calls.at(-1)![4](state)
  await import('../browser-extension/panel')
  Object.defineProperty(get('preview'), 'decode', { value: async () => {} })
  expect(get('purpose').hidden).toBe(!voice)
  if (voice) get('audio').click()
  get('key').value = 'g2br_' + 'abcdefgh'.repeat(5) + 'abA'
  get(mail ? 'mail' : 'start').click()
  expect(get('key').value).toBe('')
  expect(browserChannel).toHaveBeenCalledOnce()
  expect(get('mail').hidden).toBe(!mail)
  if (mail) {
    expect(vi.mocked(browserChannel).mock.calls[0]![2]).toMatchObject({ mail: true })
    const client = vi.mocked(browserChannel).mock.results[0]!.value
    report({ kind: 'mailOpen' })
    get('deliver').click()
    report({ kind: 'mailPair' })
    expect(client.invite).not.toHaveBeenCalled()
    expect(get('invite').hidden).toBe(false)
    get('deliver').click()
    expect(client.invite).toHaveBeenCalledOnce()
    report({ kind: 'mailSent' })
    expect(get('invite').hidden).toBe(true)
    expect(get('status').textContent).toContain('5分以内')
    report({ kind: 'exchanging' })
  } else {
    report({ kind: 'offer', code: 'ABCDEF' })
    expect(get('value').textContent).toBe('ABCDEF')
  }
  report({ kind: 'verify', compare: 'a'.repeat(32) })
  get('approve').click()
  expect(approve).toHaveBeenCalledWith('a'.repeat(32))
  report({ kind: 'ready', received: 0 })
  expect(captureVisibleTab).not.toHaveBeenCalled()
  get('capture').click()
  if (!voice) await vi.waitFor(() => expect(get('review').hidden).toBe(false))
  else {
    expect(vi.mocked(browserChannel).mock.calls[0]![2]).toMatchObject({ media: 'audio' })
    expect(get('screen').hidden).toBe(true)
    expect(get('listen').hidden).toBe(false)
    expect(get('begin').disabled).toBe(true)
    expect(captureVisibleTab).not.toHaveBeenCalled()
    get('begin').click()
    expect(captureTabAudio).not.toHaveBeenCalled()
  }
  expect(send).not.toHaveBeenCalled()
  return {
    send,
    close,
    report,
    captureVisibleTab,
    query,
    switchTab: () => activated.addListener.mock.calls[0]![0]({ windowId: 1 }),
  }
}
it('sends one approved image and clears on receipt', async () => {
  const { send, report, captureVisibleTab } = await panel()
  get('send').click()
  get('send').click()
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
  expect(send).toHaveBeenCalledWith(jpeg(), expect.any(Function))
  expect(captureVisibleTab).toHaveBeenCalledOnce()
  report({ kind: 'busy' })
  expect(get('capture').disabled).toBe(true)
  report({ kind: 'ready', received: 1 })
  expect(get('preview').hasAttribute('src')).toBe(false)
  expect(get('capture').disabled).toBe(false)
})
it.each(['discard', 'switch', 'hide'])('clears unsent images on %s', async (kind) => {
  const { send, switchTab } = await panel()
  if (kind === 'discard') get('discard').click()
  if (kind === 'switch') switchTab()
  if (kind === 'hide') window.dispatchEvent(new Event('pagehide'))
  expect(get('preview').hasAttribute('src')).toBe(false)
  get('send').click()
  expect(send).not.toHaveBeenCalled()
})
it('closes a transfer on activation changes during sealing', async () => {
  const { send, close, switchTab } = await panel()
  get('send').click()
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
  switchTab()
  expect(close).toHaveBeenCalledOnce()
})
it('keeps recovery guidance visible on a fresh panel and during delivery', async () => {
  const { report } = await panel()
  report({ kind: 'busy' })
  const notice = get('recovery')
  expect(notice?.parentElement?.tagName).toBe('MAIN')
  expect(notice.hidden).toBe(false)
  expect(notice.textContent).toContain('再送前にスマホ')
  expect(notice.textContent).toContain('再接続')
})

it('keeps the receipt when the phone closes immediately after acceptance', async () => {
  const { send, report } = await panel()
  get('send').click()
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
  report({ kind: 'busy' })
  report({ kind: 'ready', received: 1 })
  report({ kind: 'ended', uncertain: false })
  expect(get('status').textContent).toContain('スマホが画像を受け取りました')
})

it.each(['capture', 'reconnect'])('forgets a previous receipt on a new %s', async (kind) => {
  const { report, send } = await panel()
  get('send').click()
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
  report({ kind: 'busy' })
  report({ kind: 'ready', received: 1 })
  if (kind === 'capture') get('capture').click()
  else {
    report({ kind: 'ended', uncertain: false })
    get('key').value = 'g2br_' + 'abcdefgh'.repeat(5) + 'abA'
    get('start').click()
    expect(browserChannel).toHaveBeenCalledTimes(2)
  }
  report({ kind: 'ended', uncertain: false })
  expect(get('status').textContent).not.toContain('スマホが画像を受け取りました')
})

it('offers email only in the enabled build and requires separate consent', async () => {
  await panel(true)
})

it.each([true, false])('requires consent for tab audio and stops on switching, mail %s', async (mail) => {
  const { switchTab, close, query } = await panel(mail, true)
  get('consent').click()
  await vi.waitFor(() => expect(get('begin').disabled).toBe(false))
  get('begin').click()
  await vi.waitFor(() => expect(captureTabAudio).toHaveBeenCalledOnce())
  const [id, signal, valid, submit, started] = vi.mocked(captureTabAudio).mock.calls[0]!
  expect(id).toBe(2)
  expect(valid()).toBe(true)
  started()
  expect(get('status').textContent).toContain('送信中')
  const audio = vi.mocked(browserChannel).mock.results[0]!.value.audio
  audio.mockReturnValue(true)
  expect(submit(new ArrayBuffer(1280), 0)).toBe(true)
  const allowed = audio.mock.calls[0][2]
  expect(await allowed()).toBe(true)
  query.mockResolvedValue([
    { windowId: 1, id: 3, active: true, incognito: false, url: 'https://other.invalid', status: 'complete' },
  ])
  expect(await allowed()).toBe(false)
  switchTab()
  expect(valid()).toBe(false)
  expect(signal.aborted).toBe(true)
  expect(close).toHaveBeenCalledOnce()
  expect(get('status').textContent).toContain('終了')
})
it('cancels consent when the active tab changes before capture', async () => {
  const { switchTab } = await panel(false, true)
  get('consent').click()
  await vi.waitFor(() => expect(get('begin').disabled).toBe(false))
  switchTab()
  expect(get('begin').disabled).toBe(true)
  expect(captureTabAudio).not.toHaveBeenCalled()
})

it('ends pairing when inspecting the tab stalls before capture', async () => {
  const { query, close } = await panel(false, true)
  get('consent').click()
  await vi.waitFor(() => expect(get('begin').disabled).toBe(false))
  query.mockClear().mockImplementationOnce(() => new Promise(() => {}))
  vi.useFakeTimers()
  try {
    get('begin').click()
    await vi.advanceTimersByTimeAsync(10001)
    expect(query).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
    expect(captureTabAudio).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})
it('refuses a different meeting at start even before the navigation event arrives', async () => {
  const { query, close } = await panel(false, true)
  get('consent').click()
  await new Promise((resolve) => setTimeout(resolve, 0))
  query.mockResolvedValue([
    { windowId: 1, id: 2, active: true, incognito: false, url: 'https://page.invalid/next', status: 'complete' },
  ])
  get('begin').click()
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(captureTabAudio).not.toHaveBeenCalled()
  expect(close).toHaveBeenCalledOnce()
})
