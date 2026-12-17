// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { mountGuest } from '../worker/audience/guest'

const session = 'b'.repeat(32)
const guest = 'g2qg_' + 'c'.repeat(32)
const ticket = 'ABCDEF.' + session
const id = 'd'.repeat(32)
const one = { id, name: '<img src=x>', text: '<b>質問</b>', votes: 1, voted: false }
const joined = () => Response.json({ session, guest })
const list = () => Response.json({ questions: [one] })
let dispose: (() => void) | undefined
function setup(fragment = '') {
  const send = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('private transport failure'))
  history.replaceState(null, '', '/join' + fragment)
  dispose = mountGuest(document.body)
  return send
}
function control<T extends HTMLElement = HTMLButtonElement>(name: string) {
  const el = document.querySelector<T>('[data-action="' + name + '"]')
  if (!el) throw Error('missing ' + name)
  return el
}
function fill(name: string, text: string) {
  const el = control<HTMLInputElement>(name)
  el.value = text
  el.dispatchEvent(new Event('input', { bubbles: true }))
}
const click = (name: string) => control(name).click()
const rendered = () => document.body.textContent ?? ''
afterEach(() => {
  dispose?.()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})
it('removes QR details before confirmation and never downgrades an expired QR', async () => {
  const send = setup('#' + ticket).mockResolvedValueOnce(Response.json({ error: 'unavailable' }, { status: 403 }))
  expect(location.hash).toBe('')
  expect(send).not.toHaveBeenCalled()
  expect(rendered()).toContain('12時間')
  click('join')
  await vi.waitFor(() => expect(rendered()).toContain('確認'))
  expect(send).toHaveBeenCalledTimes(1)
  expect(Object.fromEntries(send.mock.calls[0]![1]!.body as URLSearchParams)).toEqual({
    action: 'join',
    code: 'ABCDEF',
    session,
  })
  expect(send.mock.calls[0]![1]).toMatchObject({
    method: 'POST',
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'origin',
  })
})
it('retains one request ID through uncertain delivery, displays literal names and clears on pagehide', async () => {
  const send = setup().mockResolvedValueOnce(joined()).mockResolvedValueOnce(list())
  fill('code', 'abcdef')
  await vi.waitFor(() => expect(control('join').disabled).toBe(false))
  click('join')
  await vi.waitFor(() => expect(rendered()).toContain(one.text))
  expect(document.querySelector('img')).toBeNull()
  fill('text', '発表資料の公開予定は？')
  await vi.waitFor(() => expect(control('ask').disabled).toBe(false))
  click('ask')
  await Promise.resolve()
  await vi.waitFor(() => expect(rendered()).toContain('再送できます'))
  await vi.waitFor(() => expect(control('ask').disabled).toBe(false))
  expect(rendered()).not.toContain('private transport failure')
  const sent = () =>
    send.mock.calls.map(([, init]) => init?.body as URLSearchParams).filter((x) => x.get('action') === 'ask')
  expect(sent()).toHaveLength(1)
  click('ask')
  await Promise.resolve()
  await vi.waitFor(() => expect(rendered()).toContain('再送できます'))
  await vi.waitFor(() => expect(control('ask').disabled).toBe(false))
  expect(sent()).toHaveLength(2)
  expect(sent()[1]!.get('requestId')).toMatch(/^[a-f0-9]{32}$/)
  expect(sent()[1]!.get('requestId')).toBe(sent()[0]!.get('requestId'))
  fill('text', '変更後の質問')
  await Promise.resolve()
  click('ask')
  await vi.waitFor(() => expect(sent()).toHaveLength(3))
  expect(sent()[2]!.get('requestId')).not.toBe(sent()[0]!.get('requestId'))
  window.dispatchEvent(new Event('pagehide'))
  await vi.waitFor(() => expect(rendered()).not.toContain(one.text))
  expect(document.querySelector('textarea')).toBeNull()
  expect(rendered()).not.toContain(guest)
})

it('disables a recorded vote and clears the room when closed', async () => {
  const send = setup('#' + ticket)
    .mockResolvedValueOnce(joined())
    .mockResolvedValueOnce(list())
  click('join')
  await vi.waitFor(() => expect(rendered()).toContain(one.text))
  send
    .mockResolvedValueOnce(Response.json({ id }))
    .mockResolvedValueOnce(Response.json({ questions: [{ ...one, votes: 2, voted: true }] }))
  click('vote')
  await vi.waitFor(() => expect(rendered()).toContain('投票済み'))
  expect(control('vote').disabled).toBe(true)
  expect(rendered()).toContain('2票')
  expect(Object.fromEntries(send.mock.calls[2]![1]!.body as URLSearchParams)).toEqual({
    action: 'vote',
    code: 'ABCDEF',
    session,
    guest,
    id,
  })
  send.mockResolvedValueOnce(new Response(null, { status: 410 }))
  click('refresh')
  await vi.waitFor(() => expect(rendered()).not.toContain(one.text))
  expect(rendered()).toContain('終了')
  expect(document.querySelector('textarea')).toBeNull()
})
it('ignores the old list after leaving during a refresh', async () => {
  const send = setup('#' + ticket)
    .mockResolvedValueOnce(joined())
    .mockResolvedValueOnce(list())
  click('join')
  await vi.waitFor(() => expect(rendered()).toContain(one.text))
  let release!: (response: Response) => void
  send.mockReturnValueOnce(
    new Promise((resolve) => {
      release = resolve
    }),
  )
  click('refresh')
  await vi.waitFor(() => expect(control('refresh').disabled).toBe(true))
  const signal = send.mock.calls[2]![1]!.signal
  click('leave')
  expect(signal?.aborted).toBe(true)
  release(list())
  await vi.waitFor(() => expect(rendered()).toContain('退出しました'))
  expect(rendered()).not.toContain(one.text)
  expect(control<HTMLInputElement>('code').value).toBe('')
})
it('blocks a truncated QR rather than joining with just its code', async () => {
  const send = setup('#ABCDEF.')
  expect(location.hash).toBe('')
  expect(rendered()).toContain('読み取れません')
  expect(document.querySelector('[data-action="join"]')).toBeNull()
  expect(send).not.toHaveBeenCalled()
})

it('refreshes on returning to the page and clears a closed room without a tap', async () => {
  const send = setup('#' + ticket)
    .mockResolvedValueOnce(joined())
    .mockResolvedValueOnce(list())
  click('join')
  await vi.waitFor(() => expect(rendered()).toContain(one.text))
  send.mockResolvedValueOnce(new Response(null, { status: 410 }))
  document.dispatchEvent(new Event('visibilitychange'))
  await vi.waitFor(() => expect(rendered()).toContain('受付が終了'))
  expect(rendered()).not.toContain(one.text)
})

it('requires fresh consent for a second QR in the same tab', async () => {
  const send = setup('#' + ticket)
    .mockResolvedValueOnce(joined())
    .mockResolvedValueOnce(list())
  click('join')
  await vi.waitFor(() => expect(rendered()).toContain(one.text))
  fill('text', '前の会場')
  history.replaceState(null, '', '/join#BCDEFG.' + 'e'.repeat(32))
  window.dispatchEvent(new Event('hashchange'))
  await vi.waitFor(() => expect(rendered()).not.toContain(one.text))
  expect(control<HTMLInputElement>('code').value).toBe('BCDEFG')
  expect(location.hash).toBe('')
  expect(document.querySelector('textarea')).toBeNull()
  expect(send).toHaveBeenCalledTimes(2)
})
it('leaves if the first authenticated list is already forbidden', async () => {
  setup('#' + ticket)
    .mockResolvedValueOnce(joined())
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
  click('join')
  await vi.waitFor(() => expect(rendered()).toContain('期限が切れました'))
  expect(document.querySelector('textarea')).toBeNull()
})
it('discards the old room when the new QR contains only a fragment marker', async () => {
  setup('#' + ticket)
    .mockResolvedValueOnce(joined())
    .mockResolvedValueOnce(list())
  click('join')
  await vi.waitFor(() => expect(rendered()).toContain(one.text))
  history.replaceState(null, '', '/join#')
  window.dispatchEvent(new Event('hashchange'))
  await vi.waitFor(() => expect(rendered()).not.toContain(one.text))
  expect(rendered()).toContain('読み取れません')
  expect(location.href).not.toContain('#')
})
