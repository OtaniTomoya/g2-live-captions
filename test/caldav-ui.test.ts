// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { loadSettings } from '../src/config'
import { caldavAccount } from '../src/personal-task-account'
import { CALDAV_ORIGINS } from '../src/providers'

const site = 'https://tasks.example.invalid'
const allowed = CALDAV_ORIGINS as Set<string>
const caldavCurrent = caldavAccount.current

import { $, click, configured, disabled, harness, input, ion, settle, top } from './helpers/ui'

const token = 'g2cal_' + 'a'.repeat(43)
const field = () => $('[data-caldav=token]')
const consent = () => $('[data-caldav=consent]')
const submit = () => $('[data-caldav=connect]')
const ok = () =>
  new Response(
    '<d:multistatus xmlns:d="DAV:"><d:response><d:href>/tasks/</d:href><d:propstat><d:prop><d:displayname>private-home</d:displayname></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>',
    { status: 207, headers: { 'Content-Type': 'application/xml' } },
  )
afterEach(() => {
  allowed.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
async function open(settings = configured()) {
  vi.stubGlobal('origin', 'https://phone.example.org')
  allowed.add(site)
  const h = await harness(settings)
  const send = vi.fn<typeof fetch>(async () => ok())
  vi.stubGlobal('fetch', send)
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid=nav-caldav]'))
  return { ...h, send }
}
async function enter(value = token) {
  await click($('[data-caldav=setup]'))
  expect(field().getAttribute('type')).toBe('password')
  await input(field(), value)
  await ion(consent(), 'ionChange', { checked: true })
}
it('binds permission to the exact input and submits only once', async () => {
  const { send, kv, db } = await open()
  await enter()
  expect(top().textContent).toContain(site)
  expect(disabled(submit())).toBe(false)
  await input(field(), 'b'.repeat(40))
  expect(disabled(submit())).toBe(true)
  await click(submit())
  expect(send).not.toHaveBeenCalled()
  await input(field(), token)
  await ion(consent(), 'ionChange', { checked: true })
  const button = submit()
  button.click()
  button.click()
  await vi.waitFor(async () => {
    const saved = (await loadSettings(kv)).caldav
    expect(saved?.apiKey).toBe(token)
    expect(await caldavCurrent(db, saved!.generation)).toBe(true)
  })
  expect(send).toHaveBeenCalledOnce()
  expect(top().textContent).not.toContain('private-home')
  expect(send.mock.calls[0]![0]).toBe(site + '/tasks/')
  expect(top().textContent).not.toContain(token)
  expect(top().querySelector('[data-caldav=token]')).toBeNull()
})
it.each([' ' + token, token + ' ', 'a'.repeat(129), 'short', ''])(
  'rejects invalid input %# without network',
  async (value) => {
    const { send, kv } = await open()
    await enter(value)
    await click(submit())
    expect(send).not.toHaveBeenCalled()
    expect((await loadSettings(kv)).caldav).toBeNull()
  },
)
it.each([
  [401, '専用パスワード'],
  [403, '権限'],
  [500, '通信'],
] as const)('reports status %i without reflecting a response', async (status, notice) => {
  const { send, kv } = await open()
  send.mockResolvedValueOnce(new Response('sensitive-response' + token, { status }))
  await enter()
  await click(submit())
  await vi.waitFor(() => expect(top().textContent).toContain(notice))
  expect(send).toHaveBeenCalledOnce()
  expect(top().textContent).not.toContain('private-home')
  expect(top().textContent).not.toContain('sensitive-response')
  expect(top().textContent).not.toContain(token)
  expect((await loadSettings(kv)).caldav).toBeNull()
})
it.each(['pagehide', 'visibilitychange', 'ionViewWillLeave'])('discards in-flight results on %s', async (name) => {
  const { send, kv } = await open()
  let finish!: (res: Response) => void
  const pending = new Promise<Response>((resolve) => {
    finish = resolve
  })
  send.mockReturnValueOnce(pending)
  await enter()
  await click(submit())
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
  const target = name === 'pagehide' ? window : name === 'visibilitychange' ? document : top()
  target.dispatchEvent(new Event(name))
  expect(send.mock.calls[0]![1]?.signal?.aborted).toBe(true)
  finish(ok())
  await settle()
  expect((await loadSettings(kv)).caldav).toBeNull()
  expect(top().querySelector('[data-caldav=token]')).toBeNull()
})
it('does not activate a token when the page disappears during native storage', async () => {
  const { kv, db } = await open()
  await enter()
  const set = kv.set
  let writes = 0
  kv.set = async (k, v) => {
    writes++
    top().dispatchEvent(new Event('ionViewWillLeave'))
    return set(k, v)
  }
  await click(submit())
  await vi.waitFor(() => expect(writes).toBe(2))
  expect((await loadSettings(kv)).caldav).toBeNull()
  await settle()
  expect((await db.caldavEpoch.get('current'))?.revision ?? null).toBeNull()
  kv.set = set
  await enter()
  await click(submit())
  await vi.waitFor(async () => expect((await loadSettings(kv)).caldav?.apiKey).toBe(token))
})
it('disallows new connections in private mode', async () => {
  const { send } = await open(configured({ privateMode: true }))
  expect(top().querySelector('[data-caldav=setup]')).toBeNull()
  expect(send).not.toHaveBeenCalled()
})
it.each([true, false])('can forget an inactive token offline, private=%s', async (privateMode) => {
  const { kv, send } = await open(
    configured({ privateMode, caldav: { origin: site, apiKey: token, generation: crypto.randomUUID() } }),
  )
  expect(top().textContent).not.toContain(token)
  await click($('[data-caldav=disconnect]'))
  expect((await loadSettings(kv)).caldav).not.toBeNull()
  expect(top().textContent).toContain('未確認')
  await click($('[data-caldav=forget]'))
  await vi.waitFor(async () => expect((await loadSettings(kv)).caldav).toBeNull())
  expect(send).not.toHaveBeenCalled()
})
it.each(['tab', 'submit', 'page'])('clears the password element on %s', async (reason) => {
  const { env } = await open()
  await enter()
  const element = field() as HTMLInputElement
  expect(element.value).toBe(token)
  if (reason === 'tab') env.nav.selectTab('home')
  else if (reason === 'submit') await click(submit())
  else top().dispatchEvent(new Event('ionViewWillLeave'))
  await settle()
  expect(element.value).toBe('')
})
it('permits a new entry after a failed write, without replaying the token', async () => {
  const { kv, send } = await open()
  vi.spyOn(kv, 'set').mockResolvedValueOnce(false)
  await enter()
  await click(submit())
  await vi.waitFor(() => expect(top().textContent).toContain('保存状況'))
  expect((await loadSettings(kv)).caldav).toBeNull()
  expect((field() as HTMLInputElement).value ?? '').toBe('')
  expect(disabled(submit())).toBe(true)
  await input(field(), token)
  await ion(consent(), 'ionChange', { checked: true })
  await click(submit())
  await vi.waitFor(async () => expect((await loadSettings(kv)).caldav?.apiKey).toBe(token))
  expect(send).toHaveBeenCalledTimes(2)
})
it('does not contact CalDAV when the input is another saved key', async () => {
  const s = configured()
  s.sttProviders[0]!.endpoint.apiKey = token
  const { send } = await open(s)
  await enter()
  expect(disabled(submit())).toBe(true)
  await click(submit())
  expect(send).not.toHaveBeenCalled()
})
it.each(['same', 'newer', 'unreadable'])(
  'cleans only the same interrupted attempt after activation failure, %s',
  async (reason) => {
    const { kv, db } = await open()
    const newer = { origin: site, apiKey: 'g2cal_' + 'b'.repeat(43), generation: crypto.randomUUID() }
    vi.spyOn(db.caldavEpoch, 'put').mockImplementationOnce(() => {
      if (reason === 'newer') {
        const key = Object.keys(kv.data)[0]!
        kv.data[key] = JSON.stringify({ ...JSON.parse(kv.data[key]!), caldav: newer })
      } else if (reason === 'unreadable') vi.spyOn(kv, 'get').mockRejectedValueOnce(new Error())
      throw new Error()
    })
    await enter()
    await click(submit())
    await vi.waitFor(() => expect(top().textContent).toContain('保存状況'))
    const record = (await loadSettings(kv)).caldav
    if (reason === 'newer') expect(record).toEqual(newer)
    else if (reason === 'same') expect(record).toBeNull()
    else expect(record?.apiKey).toBe(token)
    expect(await db.caldavEpoch.count()).toBe(0)
  },
)
it.each([true, false])('reports native settings read failure separately from network, before=%s', async (before) => {
  const { kv, send } = await open()
  await enter()
  const fail = () => vi.spyOn(kv, 'get').mockRejectedValueOnce(new Error(token))
  if (before) fail()
  else
    send.mockImplementationOnce(async () => {
      fail()
      return ok()
    })
  await click(submit())
  await vi.waitFor(() => expect(top().textContent).toContain('端末の設定を読み取れません'))
  expect(top().textContent).not.toContain(token)
  expect(send).toHaveBeenCalledTimes(before ? 0 : 1)
  expect((await loadSettings(kv)).caldav).toBeNull()
})
it.each(['\n', '\r', '\r\n'])('refuses a paste before password input can normalize line breaks %#', async (line) => {
  const { send } = await open()
  await enter()
  const event = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', { value: { getData: () => token + line } })
  field().dispatchEvent(event)
  await settle()
  expect(event.defaultPrevented).toBe(true)
  expect((field() as HTMLInputElement).value).toBe('')
  expect(disabled(submit())).toBe(true)
  await click(submit())
  expect(send).not.toHaveBeenCalled()
})

it.each([false, true])('unconfigured build offers only offline removal when saved=%s', async (saved) => {
  vi.stubGlobal('origin', 'https://phone.example.org')
  const h = await harness(
    configured({ caldav: saved ? { apiKey: token, generation: crypto.randomUUID(), origin: site } : null }),
  )
  const send = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', send)
  h.env.nav.selectTab('settings')
  await settle()
  if (!saved) expect(top().querySelector('[data-testid=nav-caldav]')).toBeNull()
  else {
    await click($('[data-testid=nav-caldav]'))
    await click($('[data-caldav=disconnect]'))
    await click($('[data-caldav=forget]'))
    await vi.waitFor(async () => expect((await loadSettings(h.kv)).caldav).toBeNull())
  }
  expect(send).not.toHaveBeenCalled()
})
it('does not save an account after a 207 with malformed XML', async () => {
  const { kv, send } = await open()
  send.mockResolvedValueOnce(new Response('<broken>', { status: 207, headers: { 'Content-Type': 'text/xml' } }))
  await enter()
  await click(submit())
  await vi.waitFor(() => expect(top().textContent).toContain('通信'))
  expect((await loadSettings(kv)).caldav).toBeNull()
  expect(send).toHaveBeenCalledOnce()
})
it('does not restore password or consent after pagehide and persisted pageshow', async () => {
  const { send } = await open()
  await enter()
  const old = field() as HTMLIonInputElement
  window.dispatchEvent(new Event('pagehide'))
  window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
  await settle()
  expect(old.value).toBe('')
  expect(top().querySelector('[data-caldav=token]')).toBeNull()
  await click($('[data-caldav=setup]'))
  expect((field() as HTMLIonInputElement).value ?? '').toBe('')
  expect(disabled(submit())).toBe(true)
  expect(send).not.toHaveBeenCalled()
})
