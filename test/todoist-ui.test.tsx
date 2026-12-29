// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { loadSettings } from '../src/config'
import { todoistCurrent } from '../src/todoist-account'
import { $, click, configured, disabled, harness, input, ion, settle, top } from './helpers/ui'

const token = 'a'.repeat(40)
const field = () => $('[data-todoist=token]')
const consent = () => $('[data-todoist=consent]')
const submit = () => $('[data-todoist=connect]')
const ok = () => Response.json({ results: [], next_cursor: null })
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
async function open(settings = configured()) {
  const h = await harness(settings)
  const send = vi.fn<typeof fetch>(async () => ok())
  vi.stubGlobal('fetch', send)
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid=nav-todoist]'))
  return { ...h, send }
}
async function enter(value = token) {
  await click($('[data-todoist=setup]'))
  expect(field().getAttribute('type')).toBe('password')
  await input(field(), value)
  await ion(consent(), 'ionChange', { checked: true })
}
it('binds permission to the exact input and submits only once', async () => {
  const { send, kv, db } = await open()
  await enter()
  expect(top().textContent).toContain('api.todoist.com')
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
    const saved = (await loadSettings(kv)).todoist
    expect(saved?.apiKey).toBe(token)
    expect(await todoistCurrent(db, saved!.generation)).toBe(true)
  })
  expect(send).toHaveBeenCalledOnce()
  expect(send.mock.calls[0]![0]).toBe('https://api.todoist.com/api/v1/projects?limit=100')
  expect(top().textContent).not.toContain(token)
  expect(top().querySelector('[data-todoist=token]')).toBeNull()
})
it.each([' ' + token, token + ' ', 'a'.repeat(129), 'short', ''])(
  'rejects invalid input %# without network',
  async (value) => {
    const { send, kv } = await open()
    await enter(value)
    await click(submit())
    expect(send).not.toHaveBeenCalled()
    expect((await loadSettings(kv)).todoist).toBeNull()
  },
)
it.each([
  [401, 'トークン'],
  [429, '上限'],
  [500, '通信'],
] as const)('reports status %i without reflecting a response', async (status, notice) => {
  const { send, kv } = await open()
  send.mockResolvedValueOnce(new Response('sensitive-response' + token, { status }))
  await enter()
  await click(submit())
  await vi.waitFor(() => expect(top().textContent).toContain(notice))
  expect(send).toHaveBeenCalledOnce()
  expect(top().textContent).not.toContain('sensitive-response')
  expect(top().textContent).not.toContain(token)
  expect((await loadSettings(kv)).todoist).toBeNull()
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
  expect((await loadSettings(kv)).todoist).toBeNull()
  expect(top().querySelector('[data-todoist=token]')).toBeNull()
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
  expect((await loadSettings(kv)).todoist).toBeNull()
  await settle()
  expect((await db.todoistEpoch.get('current'))?.revision ?? null).toBeNull()
  kv.set = set
  await enter()
  await click(submit())
  await vi.waitFor(async () => expect((await loadSettings(kv)).todoist?.apiKey).toBe(token))
})
it('disallows new connections in private mode', async () => {
  const { send } = await open(configured({ privateMode: true }))
  expect(top().querySelector('[data-todoist=setup]')).toBeNull()
  expect(send).not.toHaveBeenCalled()
})
it.each([true, false])('can forget an inactive token offline, private=%s', async (privateMode) => {
  const { kv, send } = await open(
    configured({ privateMode, todoist: { apiKey: token, generation: crypto.randomUUID() } }),
  )
  expect(top().textContent).not.toContain(token)
  await click($('[data-todoist=disconnect]'))
  expect((await loadSettings(kv)).todoist).not.toBeNull()
  expect(top().textContent).toContain('未確認')
  await click($('[data-todoist=forget]'))
  await vi.waitFor(async () => expect((await loadSettings(kv)).todoist).toBeNull())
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
  expect((await loadSettings(kv)).todoist).toBeNull()
  expect((field() as HTMLInputElement).value ?? '').toBe('')
  expect(disabled(submit())).toBe(true)
  await input(field(), token)
  await ion(consent(), 'ionChange', { checked: true })
  await click(submit())
  await vi.waitFor(async () => expect((await loadSettings(kv)).todoist?.apiKey).toBe(token))
  expect(send).toHaveBeenCalledTimes(2)
})
it('does not contact Todoist when the input is another saved key', async () => {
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
    const newer = { apiKey: 'b'.repeat(40), generation: crypto.randomUUID() }
    vi.spyOn(db.todoistEpoch, 'put').mockImplementationOnce(() => {
      if (reason === 'newer') {
        const key = Object.keys(kv.data)[0]!
        kv.data[key] = JSON.stringify({ ...JSON.parse(kv.data[key]!), todoist: newer })
      } else if (reason === 'unreadable') vi.spyOn(kv, 'get').mockRejectedValueOnce(new Error())
      throw new Error()
    })
    await enter()
    await click(submit())
    await vi.waitFor(() => expect(top().textContent).toContain('保存状況'))
    const record = (await loadSettings(kv)).todoist
    if (reason === 'newer') expect(record).toEqual(newer)
    else if (reason === 'same') expect(record).toBeNull()
    else expect(record?.apiKey).toBe(token)
    expect(await db.todoistEpoch.count()).toBe(0)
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
  expect((await loadSettings(kv)).todoist).toBeNull()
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
