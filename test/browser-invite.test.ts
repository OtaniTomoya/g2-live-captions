// @vitest-environment happy-dom
import { runInNewContext } from 'node:vm'
import { afterEach, expect, it, vi } from 'vitest'
import { deliver, landing } from '../worker/browser/invite'

afterEach(() => {
  window.dispatchEvent(new Event('pagehide'))
  document.body.replaceChildren()
})
it.each(['ok', 'bad', 'gone', 'failed'])(
  'requires one deliberate confirmation and removes the invitation fragment on %s',
  async (kind) => {
    const token = 'a'.repeat(64)
    const response = landing()
    const raw = await response.text()
    const html = new DOMParser().parseFromString(raw, 'text/html')
    const script = html.querySelector('script')!
    expect(response.headers.get('content-security-policy')).toContain(
      "script-src 'nonce-" + script.getAttribute('nonce') + "'",
    )
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(raw).not.toContain(token)
    document.body.innerHTML = html.querySelector('main')!.innerHTML
    history.replaceState(null, '', '/invite#' + (kind === 'bad' ? 'bad' : token))
    const fetch = vi.fn().mockResolvedValue({ status: kind === 'failed' ? 403 : 204 })
    runInNewContext(script.textContent!, { window, location, history, document, fetch, AbortSignal })
    expect(location.hash).toBe('')
    expect(fetch).not.toHaveBeenCalled()
    if (kind === 'gone') window.dispatchEvent(new Event('pagehide'))
    const button = document.querySelector('button')!
    button.click()
    button.click()
    await vi.waitFor(() => expect(button.disabled).toBe(true))
    if (kind === 'bad' || kind === 'gone') return expect(fetch).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledOnce()
    expect(fetch).toHaveBeenCalledWith(
      '/invite',
      expect.objectContaining({ method: 'POST', body: token, credentials: 'omit', redirect: 'error' }),
    )
    await vi.waitFor(() => expect(document.body.textContent).toContain(kind === 'ok' ? '32桁' : '確認できません'))
  },
)
it('delivers to the fixed address with no recipient or credentials in the link', async () => {
  const send = vi.fn().mockResolvedValue({ messageId: 'synthetic' })
  const env = {
    MAIL: { send },
    MAIL_FROM: 'sender@example.invalid',
    MAIL_TO: 'owner@example.invalid',
    SERVICE_ORIGIN: 'https://relay.invalid',
  }
  await deliver(env, 'a'.repeat(64))
  expect(send).toHaveBeenCalledOnce()
  expect(send).toHaveBeenCalledWith({
    from: env.MAIL_FROM,
    to: env.MAIL_TO,
    subject: 'ブラウザー接続の確認',
    text: expect.stringContaining('https://relay.invalid/invite#' + 'a'.repeat(64)),
  })
})
