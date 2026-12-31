// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { readDaily, setDaily } from '../src/chesly-daily'
import { dailyTarget } from '../src/chesly-run'
import type { ChatReply, ChatRequest } from '../src/phone-chat'
import { watchDaily } from '../src/ui/chesly-schedule'
import { $, byText, click, configured, harness, ion, settle, top } from './helpers/ui'

const owner = { user: 'usr_demo', key: 'key_demo', scope: 'read' as const }
const revision = crypto.randomUUID()
const inbox = { id: 'acct_demo', network: 'email' }
let stop: (() => void) | undefined
afterEach(() => {
  stop?.()
  stop = undefined
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
async function setup() {
  const h = await harness(configured({ chesly: { apiKey: 'ck_live_' + 'z'.repeat(32), owner, revision } }))
  const settings = h.store.get().settings
  const grant = { target: (await dailyTarget(settings))!, revision, accounts: [inbox] }
  const account = { ...inbox, display_name: '私用', status: 'connected' }
  const at = new Date(Date.now() - 2000).toISOString()
  const chat = {
    id: 'chat_demo',
    account_id: inbox.id,
    network: 'email',
    name: '連絡',
    type: 'dm',
    is_archived: false,
    is_message_request: false,
    last_message_at: at,
  }
  const message = {
    id: 'msg_demo',
    chat_id: chat.id,
    sender: { name: '相手', is_me: false },
    text: '提出をお願いします',
    sent_at: at,
    truncated: false,
    deleted: false,
    edited: false,
  }
  const fetch = vi.fn(async (url: string) => {
    const path = new URL(url).pathname
    if (path === '/v1/me')
      return Response.json({ user: { id: owner.user }, key: { id: owner.key, scope: owner.scope } })
    if (path === '/v1/accounts') return Response.json({ accounts: [account] })
    if (path === '/v1/chats') return Response.json({ chats: [chat], next_cursor: null })
    if (path.endsWith('/messages')) return Response.json({ messages: [message], next_cursor: null })
    return Response.json(chat)
  })
  vi.stubGlobal('fetch', fetch)
  const ask = vi.fn(
    async (_req: ChatRequest): Promise<ChatReply> => ({
      turn: { question: '候補', answer: { text: '1件' } },
      suggestions: [{ kind: 'request', source: 1, title: '提出', quote: message.text, due: null }],
    }),
  )
  h.env.controller.askPhone = ask
  stop = watchDaily(h.env)
  return { h, ask, fetch, account, grant }
}
async function choose() {
  const ctx = await setup()
  ctx.h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-chesly"]'))
  await vi.waitFor(() => expect(top().textContent).toContain('自動登録を設定'))
  await click(byText('自動登録を設定'))
  expect(ctx.fetch).not.toHaveBeenCalled()
  await click(byText('対象の受信箱を取得'))
  await vi.waitFor(() => expect(top().textContent).toContain('acct_demo'))
  expect(top().textContent).toContain('test-model')
  expect(top().textContent).toContain('確認なし')
  await ion($('ion-checkbox'), 'ionChange', { checked: true })
  expect(ctx.fetch).toHaveBeenCalledTimes(2)
  return ctx
}
it('requires separate consent, adds once and allows offline revocation', async () => {
  const { h, ask, fetch } = await choose()
  await click(byText('再確認して自動登録を許可'))
  await vi.waitFor(() => expect(top().textContent).toContain('1件追加'), { timeout: 3000 })
  expect(await h.db.tasks.count()).toBe(1)
  window.dispatchEvent(new Event('pagehide'))
  window.dispatchEvent(new Event('pageshow'))
  await settle()
  expect(ask).toHaveBeenCalledTimes(1)
  fetch.mockClear()
  await click(byText('自動登録を停止'))
  await vi.waitFor(() => expect(top().textContent).toContain('自動登録を設定'))
  expect((await readDaily(h.db))?.grant).toBeNull()
  expect(fetch).not.toHaveBeenCalled()
})
it.each(['changed', 'background', 'cancel'])('refuses stale approval on %s', async (kind) => {
  const { account, h, ask } = await choose()
  if (kind === 'changed') {
    account.display_name = '変更'
    await click(byText('再確認して自動登録を許可'))
    await vi.waitFor(() => expect(top().textContent).toContain('変わりました'))
  } else if (kind === 'cancel') await click(byText('キャンセル'))
  else window.dispatchEvent(new Event('pagehide'))
  await settle()
  expect(top().textContent).not.toContain('acct_demo')
  expect(await readDaily(h.db)).toBeUndefined()
  expect(ask).not.toHaveBeenCalled()
})
it.each(['private', 'target', 'unlink'])('invalidates permission on %s', async (kind) => {
  const { h, grant, fetch } = await setup()
  window.dispatchEvent(new Event('pagehide'))
  await setDaily(h.db, undefined, grant, () => true)
  await h.store.update((s) =>
    kind === 'private'
      ? { ...s, privateMode: true }
      : kind === 'unlink'
        ? { ...s, chesly: null }
        : { ...s, llmProviders: s.llmProviders.map((p) => ({ ...p, model: 'other' })) },
  )
  expect((await readDaily(h.db))?.grant).toBeNull()
  expect(fetch).not.toHaveBeenCalled()
})
it('defers until foreground and aborts on interruption without replay', async () => {
  const { h, grant, fetch, ask } = await setup()
  window.dispatchEvent(new Event('pagehide'))
  await setDaily(h.db, undefined, grant, () => true)
  await settle()
  expect(fetch).not.toHaveBeenCalled()
  const original = ask.getMockImplementation()!
  ask.mockImplementation(async (r) => {
    window.dispatchEvent(new Event('pagehide'))
    return original(r)
  })
  window.dispatchEvent(new Event('pageshow'))
  await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce())
  window.dispatchEvent(new Event('pageshow'))
  await settle()
  expect((await readDaily(h.db))?.last?.outcome).toBe('unknown')
  expect(await h.db.tasks.count()).toBe(0)
  expect(ask).toHaveBeenCalledOnce()
})
it.each(['busy', 'closeError'] as const)('waits for translation %s to clear', async (field) => {
  const { h, grant, fetch, ask } = await setup()
  stop?.()
  let notify = () => {}
  const state = { busy: false, closeError: false, running: false }
  state[field] = true
  const translate = {
    getTranslateState: () => state,
    subscribe: (fn: () => void) => {
      notify = fn
      return () => {}
    },
  } as unknown as NonNullable<typeof h.env.translate>
  stop = watchDaily({ ...h.env, translate })
  await setDaily(h.db, undefined, grant, () => true)
  await settle(30)
  expect(fetch).not.toHaveBeenCalled()
  state[field] = false
  notify()
  await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce())
  await vi.waitFor(async () => expect(await h.db.tasks.count()).toBe(1))
})
it('expires consent even if the timeout has not fired', async () => {
  const { h } = await choose()
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 301000)
  await click(byText('再確認して自動登録を許可'))
  await settle()
  expect((await readDaily(h.db))?.grant).toBeUndefined()
  expect(top().textContent).not.toContain('acct_demo')
})
it('lets the user disconnect with a corrupt daily grant', async () => {
  const { h, grant } = await setup()
  window.dispatchEvent(new Event('pagehide'))
  await h.db.cheslyDaily.put({ id: 'current', generation: 'bad', grant, last: null })
  await h.store.update((s) => ({ ...s, chesly: null }))
  expect(h.store.get().settings.chesly).toBeNull()
  expect((await readDaily(h.db))?.grant).toBeNull()
  expect((await readDaily(h.db))?.last?.outcome).toBe('unknown')
})

import { readDigest, setDigest } from '../src/digest-ledger'
import { DIGEST_WORKERS } from '../src/providers'

const origin = 'https://digest.invalid'
const workers = DIGEST_WORKERS as Set<string>
const apiKey = 'g2dg_' + 'A'.repeat(43)
afterEach(() => {
  workers.delete(origin)
})
async function connect(hour = 8) {
  vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2027, 0, 2, hour))
  vi.stubGlobal('origin', 'https://app.invalid')
  workers.add(origin)
  const ctx = await setup()
  const binding = { pin: btoa('a'.repeat(32)), zone: 'UTC' }
  const posts: URLSearchParams[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url !== origin + '/digest') return ctx.fetch(url)
    const body = init.body as URLSearchParams
    posts.push(body)
    return Response.json(body.get('action') === 'inspect' ? binding : { state: 'accepted' })
  })
  ctx.h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-chesly"]'))
  await vi.waitFor(() => expect(top().textContent).toContain('朝メールに接続'))
  await click(byText('朝メールに接続'))
  await ion($('ion-input[label="朝メール専用キー"]'), 'ionInput', { value: apiKey })
  await click(byText('朝メールの接続を確認'))
  await vi.waitFor(() => expect(top().textContent).toContain('本人宛を確認して保存'))
  expect(ctx.h.store.get().settings.digest).toBeNull()
  expect(top().textContent).not.toContain(apiKey)
  return { ...ctx, binding, posts }
}
async function prepare(hour = 8) {
  const ctx = await connect(hour)
  await click(byText('本人宛を確認して保存'))
  await vi.waitFor(() => expect(top().textContent).toContain('朝メールを設定'))
  expect(ctx.posts).toHaveLength(2)
  expect((await readDigest(ctx.h.db))?.grant).toBeNull()
  expect(ctx.fetch).not.toHaveBeenCalled()
  await click(byText('朝メールを設定'))
  await click(byText('朝メールの受信箱を取得'))
  await vi.waitFor(() => expect(top().textContent).toContain('acct_demo'))
  expect(top().textContent).toContain('test-model')
  expect(top().textContent).toContain(origin)
  await ion($('ion-checkbox'), 'ionChange', { checked: true })
  return ctx
}
it('sends only after explicit mail authorization, stops and unlinks offline', async () => {
  const { h, posts, ask } = await prepare()
  await click(byText('本人宛の朝メールを許可'))
  await vi.waitFor(() => expect(top().textContent).toContain('到着は未確認'), { timeout: 4000 })
  expect(posts.map((p) => p.get('action'))).toEqual(['inspect', 'inspect', 'inspect', 'inspect', 'deliver'])
  expect(ask).toHaveBeenCalledOnce()
  expect(await h.db.tasks.count()).toBe(0)
  expect(await readDaily(h.db)).toBeUndefined()
  vi.stubGlobal('fetch', vi.fn())
  await click(byText('朝メールを停止'))
  await vi.waitFor(async () => expect((await readDigest(h.db))?.grant).toBeNull())
  await click(byText('朝メールを停止して接続を解除'))
  await vi.waitFor(() => expect(h.store.get().settings.digest).toBeNull())
  expect(globalThis.fetch).not.toHaveBeenCalled()
})
it('rejects a changed pin before saving', async () => {
  const { h, binding } = await connect()
  binding.pin = btoa('b'.repeat(32))
  await click(byText('本人宛を確認して保存'))
  await vi.waitFor(() => expect(top().textContent).toContain('保存状態'))
  expect(h.store.get().settings.digest).toBeNull()
})
it('clears draft on pagehide', async () => {
  const { h } = await connect()
  window.dispatchEvent(new Event('pagehide'))
  await settle()
  expect(top().textContent).not.toContain('本人宛を確認して保存')
  expect(h.store.get().settings.digest).toBeNull()
})
it('rejects a changed pin before enabling', async () => {
  const { h, binding, ask } = await prepare()
  binding.pin = btoa('b'.repeat(32))
  await click(byText('本人宛の朝メールを許可'))
  await vi.waitFor(() => expect(top().textContent).toContain('変わりました'))
  expect((await readDigest(h.db))?.grant).toBeNull()
  expect(ask).not.toHaveBeenCalled()
})
it('waits for morning and does not retry an interrupted run', async () => {
  const { h, posts, ask } = await prepare(5)
  await click(byText('本人宛の朝メールを許可'))
  await vi.waitFor(async () => expect((await readDigest(h.db))?.grant).toBeTruthy())
  expect((await readDigest(h.db))?.last).toBeNull()
  window.dispatchEvent(new Event('pagehide'))
  vi.mocked(Date.now).mockReturnValue(Date.UTC(2027, 0, 2, 6))
  const original = ask.getMockImplementation()!
  ask.mockImplementation(async (req) => {
    window.dispatchEvent(new Event('pagehide'))
    return original(req)
  })
  window.dispatchEvent(new Event('pageshow'))
  await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce())
  window.dispatchEvent(new Event('pageshow'))
  await settle(40)
  expect((await readDigest(h.db))?.last?.outcome).toBe('reserved')
  expect(ask).toHaveBeenCalledOnce()
  expect(posts).toHaveLength(3)
})
it('serializes daily extraction and mail while both are eligible', async () => {
  const { h, grant, ask } = await prepare()
  window.dispatchEvent(new Event('pagehide'))
  const service = h.store.get().settings.digest!
  const row = await readDigest(h.db)
  await setDigest(h.db, row?.generation, { ...grant, service: service.revision, zone: 'UTC' }, () => true)
  await setDaily(h.db, undefined, grant, () => true)
  const original = ask.getMockImplementation()!
  let concurrent = 0,
    max = 0
  ask.mockImplementation(async (req) => {
    max = Math.max(max, ++concurrent)
    await settle(60)
    concurrent--
    return original(req)
  })
  window.dispatchEvent(new Event('pageshow'))
  await vi.waitFor(
    async () => {
      expect((await readDigest(h.db))?.last?.outcome).toBe('accepted')
      expect((await readDaily(h.db))?.last?.added).toBe(1)
    },
    { timeout: 4000 },
  )
  expect(ask).toHaveBeenCalledTimes(2)
  expect(max).toBe(1)
})
it.each(['settings', 'ledger', 'abort'])(
  'recovers a transient %s read on the next minute before reservation',
  async (kind) => {
    const { h, grant, posts } = await prepare()
    window.dispatchEvent(new Event('pagehide'))
    const service = h.store.get().settings.digest!
    const row = await readDigest(h.db)
    await setDigest(h.db, row?.generation, { ...grant, service: service.revision, zone: 'UTC' }, () => true)
    await settle(20)
    const timers = vi.spyOn(window, 'setInterval')
    const fail =
      kind === 'settings'
        ? vi.spyOn(h.env.store, 'verifyChesly').mockRejectedValueOnce(Error())
        : vi.spyOn(h.db.cheslyDigest, 'limit').mockImplementationOnce(() => {
            if (kind === 'abort') throw new DOMException('', 'AbortError')
            throw Error()
          })
    window.dispatchEvent(new Event('pageshow'))
    await vi.waitFor(() => expect(fail).toHaveBeenCalled())
    await settle(20)
    expect((await readDigest(h.db))?.last).toBeNull()
    const tick = timers.mock.calls.find(([, ms]) => ms === 60000)![0] as () => void
    tick()
    await vi.waitFor(async () => expect((await readDigest(h.db))?.last?.outcome).toBe('accepted'), { timeout: 2000 })
    tick()
    await settle()
    expect(posts.filter((p) => p.get('action') === 'deliver')).toHaveLength(1)
  },
)
