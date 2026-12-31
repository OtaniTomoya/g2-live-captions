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
