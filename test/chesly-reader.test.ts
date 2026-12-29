// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { $, byText, click, configured, harness, settle, top } from './helpers/ui'

const revision = crypto.randomUUID()
const owner = { user: 'usr_test', key: 'key_demo', scope: 'read' as const }
const apiKey = 'ck_live_' + 'z'.repeat(32)
const chat = {
  id: 'chat_1',
  account_id: 'acct_a',
  network: 'email',
  name: '連絡',
  type: 'dm',
  is_archived: false,
  is_message_request: false,
  last_message_at: null,
}
const message = {
  id: 'msg_1',
  chat_id: chat.id,
  sender: { name: '送信者', is_me: false },
  text: '<b>明日</b>',
  sent_at: null,
  truncated: true,
  edited: false,
  deleted: false,
}
afterEach(() => {
  vi.unstubAllGlobals()
})
async function open(live = false) {
  const mock = vi.fn(async (url: string) => {
    const path = new URL(url).pathname
    if (path === '/v1/me')
      return Response.json({ user: { id: owner.user }, key: { id: owner.key, scope: owner.scope } })
    if (path === '/v1/accounts')
      return Response.json({
        accounts: [
          ...(live ? [{ id: 'acct_x', network: 'email', status: 'connected', display_name: '選択外' }] : []),
          { id: 'acct_a', network: 'email', status: 'connected', display_name: 'メール' },
        ],
      })
    if (path === '/v1/chats') return Response.json({ chats: [chat], next_cursor: null })
    if (path === '/v1/chats/chat_1') return Response.json(chat)
    if (path === '/v1/chats/chat_1/messages') return Response.json({ messages: [message], next_cursor: null })
    throw Error()
  })
  vi.stubGlobal('fetch', mock)
  const h = await harness(configured({ chesly: { apiKey, owner, revision } }))
  if (live) {
    const store = h.store.forScreens(() => true)
    const { settings, modes } = store.get()
    const mode = modes.find((m) => m.id === 'conversation')!
    const consent = crypto.randomUUID()
    await store.setInboxes(
      settings,
      mode,
      { name: mode.name, mode: mode.id, consent, revision, accounts: [{ id: 'acct_a', network: 'email' }] },
      () => true,
    )
    await h.controller.startSession({ modeId: mode.id, mic: 'phone' })
    await h.db.sessions.add({
      ...session(h.controller.getState().live!.id),
      modeId: mode.id,
      endedAt: null,
      inboxConsent: consent,
    })
  }
  h.env.nav.selectTab('ask')
  await settle()
  await click($('[data-testid=chat-open]'))
  await click($('[data-testid=chesly-read]'))
  expect(mock).not.toHaveBeenCalled()
  await click(byText('受信箱の一覧を取得', 'ion-button'))
  await vi.waitFor(() => expect(top().textContent).toContain('acct_a'))
  expect(top().textContent).not.toContain('選択外')
  expect(mock).toHaveBeenCalledTimes(2)
  await click($('ion-item[button]'))
  await vi.waitFor(() => expect(top().textContent).toContain('chat_1'))
  expect(mock).toHaveBeenCalledTimes(5)
  return { h, mock }
}
it.each(['pagehide', 'cover', 'erase', 'private'])('renders only text then clears on %s', async (kind) => {
  const { h, mock } = await open()
  await click($('ion-item[button]'))
  await vi.waitFor(() => expect(top().textContent).toContain(message.text))
  expect(mock).toHaveBeenCalledTimes(9)
  expect(top().textContent).toContain('一部省略')
  if (kind === 'pagehide') window.dispatchEvent(new Event('pagehide'))
  if (kind === 'cover') top().dispatchEvent(new Event('ionViewWillLeave'))
  if (kind === 'erase') await h.db.deletion.put({ scope: 'all', id: 'other' })
  if (kind === 'private') await h.store.update((s) => ({ ...s, privateMode: true }))
  await vi.waitFor(() => expect(top().textContent).not.toContain(message.text))
  expect(top().textContent).not.toContain('acct_a')
})

import { session } from './helpers/lifecycle'

it.each(['grant', 'end', 'session', 'account'])('hides an open conversation on %s change', async (kind) => {
  const { h } = await open(true)
  await click($('ion-item[button]'))
  await vi.waitFor(() => expect(top().textContent).toContain(message.text))
  const live = h.controller.getState().live!
  if (kind === 'grant') await h.db.modes.update(live.mode.id, { inboxes: undefined })
  if (kind === 'account')
    await h.db.modes.update(live.mode.id, {
      inboxes: { ...live.mode.inboxes!, accounts: [{ id: 'acct_x', network: 'email' }] },
    })
  if (kind === 'end') h.controller.setState({ live: null })
  if (kind === 'session') await h.db.sessions.update(live.id, { endedAt: 100 })
  await vi.waitFor(() => expect(top().textContent).not.toContain(message.text))
})
it('explains the missing mode grant before any read', async () => {
  const mock = vi.fn()
  vi.stubGlobal('fetch', mock)
  const h = await harness(configured({ chesly: { apiKey, owner, revision } }))
  await h.controller.startSession({ modeId: 'conversation', mic: 'phone' })
  h.env.nav.selectTab('ask')
  await settle()
  await click($('[data-testid=chat-open]'))
  await click($('[data-testid=chesly-read]'))
  expect(top().textContent).toContain('モードで受信箱を許可')
  expect(mock).not.toHaveBeenCalled()
})

import { saveSettings } from '../src/config'

it('discards a delayed body when the saved connection is replaced', async () => {
  const { h, mock } = await open()
  let resolve!: (r: Response) => void
  const pending = new Promise<Response>((r) => {
    resolve = r
  })
  const original = mock.getMockImplementation()!
  mock.mockImplementation((url) => (url.includes('/messages?') ? pending : original(url)))
  await click($('ion-item[button]'))
  await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(9))
  await saveSettings(h.kv, { ...h.store.get().settings, chesly: { apiKey, owner, revision: crypto.randomUUID() } })
  resolve(Response.json({ messages: [message], next_cursor: null }))
  await vi.waitFor(() => expect(top().textContent).toContain('取得を中止しました'))
  expect(top().textContent).not.toContain(message.text)
})
it('distinguishes a sender named 自分 from the owner', async () => {
  const { mock } = await open()
  const original = mock.getMockImplementation()!
  mock.mockImplementation((url) =>
    url.includes('/messages?')
      ? Promise.resolve(
          Response.json({
            messages: [
              { ...message, sender: { name: '自分', is_me: false } },
              { ...message, id: 'msg_b', sender: { name: '自分', is_me: true } },
            ],
            next_cursor: null,
          }),
        )
      : original(url),
  )
  await click($('ion-item[button]'))
  await vi.waitFor(() => expect(top().textContent).toContain(message.text))
  const labels = Array.from(top().querySelectorAll('ion-item ion-label > p:first-child'), (p) => p.textContent)
  expect(labels[0]).toContain('相手（自分）')
  expect(labels[1]).toMatch(/^自分 ・/)
})

import { input, ion } from './helpers/ui'

it.each(['send', 'changed', 'cancel', 'hidden', 'revoked', 'pending', 'double', 'late', 'disconnect'])(
  'asks only after explicit approval %s',
  async (kind) => {
    const { h, mock } = await open(true)
    const ask = vi
      .fn<NonNullable<typeof h.env.controller.askPhone>>()
      .mockResolvedValue({ turn: { question: 'いつ', answer: { text: '翌日です' } } })
    h.env.controller.askPhone = ask
    await click($('ion-item[button]'))
    await vi.waitFor(() => expect(top().textContent).toContain(message.text))
    await click(byText('本文を選んで質問', 'ion-button'))
    await ion($('ion-checkbox'), 'ionChange', { checked: true })
    await input($('ion-textarea[label="本文への質問"]'), 'いつ')
    await click(byText('送信内容を確認', 'ion-button'))
    expect(ask).not.toHaveBeenCalled()
    expect(top().textContent).toContain('送信先')
    expect(top().textContent).not.toContain('送信者')
    if (kind === 'cancel') {
      await click(byText('選択に戻る', 'ion-button'))
      expect(ask).not.toHaveBeenCalled()
      return
    }
    if (kind === 'changed') {
      const original = mock.getMockImplementation()!
      mock.mockImplementation((url) =>
        url.includes('/messages?')
          ? Promise.resolve(Response.json({ messages: [{ ...message, text: '今夜' }], next_cursor: null }))
          : original(url),
      )
    }
    if (kind === 'revoked') await h.db.modes.update('conversation', { inboxes: undefined })
    if (kind === 'hidden') window.dispatchEvent(new Event('pagehide'))
    if (kind === 'revoked' || kind === 'hidden') {
      await vi.waitFor(() => expect(top().textContent).not.toContain(message.text))
      expect(ask).not.toHaveBeenCalled()
      return
    }
    const button = byText('この内容でAIに質問', 'ion-button')
    if (kind === 'disconnect') {
      const original = mock.getMockImplementation()!
      ask.mockImplementationOnce(async () => {
        mock.mockImplementation((url) =>
          url.endsWith('/accounts') ? Promise.resolve(Response.json({ accounts: [] })) : original(url),
        )
        return { turn: { question: 'いつ', answer: { text: '翌日です' } } }
      })
      await click(button)
      await vi.waitFor(() => expect(top().textContent).toContain('回答を表示できません'))
      expect(top().textContent).not.toContain('翌日です')
      return
    }
    if (kind === 'pending') {
      const original = mock.getMockImplementation()!
      let release!: (value: Response) => void
      const pending = new Promise<Response>((resolve) => {
        release = resolve
      })
      mock.mockImplementation((url) => (url.includes('/messages?') ? pending : original(url)))
      await click(button)
      await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(13))
      top().dispatchEvent(new Event('ionViewWillLeave'))
      release(Response.json({ messages: [message], next_cursor: null }))
      await settle()
      expect(ask).not.toHaveBeenCalled()
      expect(top().textContent).not.toContain(message.text)
      return
    }
    if (kind === 'late') {
      let release!: () => void
      ask.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve({ turn: { question: 'いつ', answer: { text: '遅れた回答' } } })
          }),
      )
      await click(button)
      await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce())
      window.dispatchEvent(new Event('pagehide'))
      release()
      await settle()
      expect(ask.mock.calls[0]![1].aborted).toBe(true)
      expect(top().textContent).not.toContain('遅れた回答')
      return
    }
    if (kind === 'double') await Promise.all([click(button), click(button)])
    else await click(button)
    if (kind === 'changed') {
      await vi.waitFor(() => expect(top().textContent).toContain('本文または許可'))
      expect(ask).not.toHaveBeenCalled()
    } else {
      await vi.waitFor(() => expect(top().textContent).toContain('翌日です'))
      expect(ask).toHaveBeenCalledOnce()
      const request = ask.mock.calls[0]![0]
      expect(request.inbox?.excerpts).toStrictEqual([
        { text: message.text, self: false, truncated: true, edited: false },
      ])
      expect(request.previous).toEqual([])
      expect(request.save).toBeUndefined()
    }
  },
)
