import { expect, it } from 'vitest'
import { chatPage, messagePage, sameChat } from '../src/chesly-messages'

const inbox = { id: 'acct_one', network: 'email' }
const chat = {
  id: 'chat_1',
  account_id: inbox.id,
  network: inbox.network,
  name: '受信',
  type: 'dm' as const,
  is_archived: false,
  is_message_request: false,
  last_message_at: null,
}
const message = {
  id: 'msg_1',
  chat_id: chat.id,
  sender: { name: '送信者', is_me: false },
  text: '文',
  sent_at: null,
  truncated: false,
  edited: false,
  deleted: false,
}
const unsafe = (v: string) => v.includes('secret')
it.each([{ account_id: null }, { account_id: 'acct_two' }, { network: 'other' }])(
  'rejects foreign chats %o',
  (fields) => {
    expect(() =>
      chatPage({ chats: [chat, { ...chat, id: 'chat_b', ...fields }], next_cursor: null }, inbox, unsafe),
    ).toThrow()
  },
)
it.each([
  { name: '変化' },
  { type: 'group' },
  { is_archived: true },
  { is_message_request: true },
  { account_id: 'acct_other' },
])('checks selected chat %o', (fields) => {
  expect(sameChat({ ...chat, ...fields }, inbox, chat)).toBe(false)
})
it.each([{ chat_id: 'chat_2' }, { id: 'msg_1' }, { text: 'secret' }, { email: { subject: 'secret' } }])(
  'rejects unsafe messages %o',
  async (fields) => {
    await expect(
      messagePage({ messages: [message, { ...message, id: 'msg_other', ...fields }], next_cursor: null }, chat, unsafe),
    ).rejects.toThrow()
  },
)
it('excludes deleted messages and media and labels partial responses', async () => {
  const data = await messagePage(
    {
      messages: [
        { ...message, deleted: true },
        { ...message, id: 'msg_b', text: '文'.repeat(2001), media: 'secret' },
      ],
      next_cursor: 'page',
    },
    chat,
    unsafe,
  )
  expect(data).toMatchObject({
    rows: [{ id: 'msg_b', truncated: true, text: '文'.repeat(2000) }],
    more: true,
    excluded: true,
  })
  expect(JSON.stringify(data)).not.toContain('secret')
})

import { afterEach, vi } from 'vitest'
import { listCheslyChats, listCheslyMessages } from '../src/chesly'
import { SettingsSchema } from '../src/config'
import { BUILTIN_MODES } from '../src/modes'

const revision = crypto.randomUUID()
const owner = { user: 'usr_test', key: 'key_demo', scope: 'read' }
const apiKey = 'ck_live_' + 'z'.repeat(32)
const settings = SettingsSchema.parse({ chesly: { apiKey, owner, revision } })
const base = BUILTIN_MODES[0]!
const grant = { name: base.name, mode: base.id, revision, consent: crypto.randomUUID(), accounts: [inbox] }
const source = {
  settings,
  mode: { ...base, inboxes: grant },
  inbox,
  signal: new AbortController().signal,
  current: () => true,
  verify: async () => true,
}
function setup(selected = chat) {
  const mock = vi.fn(async (url: string) => {
    const path = new URL(url).pathname
    if (path === '/v1/me')
      return Response.json({ user: { id: owner.user }, key: { id: owner.key, scope: owner.scope } })
    if (path === '/v1/accounts')
      return Response.json({ accounts: [{ ...inbox, status: 'connected', display_name: 'テスト' }] })
    if (path === '/v1/chats') return Response.json({ chats: [chat], next_cursor: null })
    if (path === '/v1/chats/chat_1') return Response.json(selected)
    if (path === '/v1/chats/chat_1/messages') return Response.json({ messages: [message], next_cursor: null })
    throw Error()
  })
  vi.stubGlobal('fetch', mock)
  return mock
}
afterEach(() => vi.unstubAllGlobals())
it('scopes email by both identifiers and performs only exact authenticated GETs', async () => {
  const fetch = setup()
  expect(await listCheslyChats(source)).toMatchObject({ data: { rows: [chat] } })
  expect(await listCheslyMessages(source, chat)).toMatchObject({ data: { rows: [{ text: '文' }] } })
  const paths = [
    'me',
    'accounts',
    'chats?account_id=acct_one&network=email&archived=false&limit=50',
    'me',
    'accounts',
    'chats/chat_1',
    'chats/chat_1/messages?limit=25',
  ]
  expect(fetch).toHaveBeenCalledTimes(paths.length)
  for (const [i, path] of paths.entries())
    expect(fetch).toHaveBeenNthCalledWith(
      i + 1,
      'https://api.chesly.app/v1/' + path,
      expect.objectContaining({
        method: 'GET',
        redirect: 'error',
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        headers: { Authorization: 'Bearer ' + apiKey },
      }),
    )
})
it.each([1, 2, 3, 4, 5, 6])('stops on revoked permission at boundary %i', async (n) => {
  const fetch = setup()
  let count = 0
  expect(await listCheslyMessages({ ...source, verify: async () => ++count !== n }, chat)).toEqual({
    error: 'cancelled',
  })
  expect(fetch).toHaveBeenCalledTimes([0, 1, 2, 2, 3, 4][n - 1]!)
})
it.each([
  undefined,
  { ...grant, accounts: [] },
  { ...grant, revision: crypto.randomUUID() },
  { ...grant, accounts: [{ ...inbox, network: 'other' }] },
])('blocks unapproved sessions %#', async (inboxes) => {
  const fetch = setup()
  expect(await listCheslyChats({ ...source, mode: { ...base, inboxes } })).toEqual({ error: 'access' })
  expect(fetch).not.toHaveBeenCalled()
})
it('checks ownership again before opening a chat', async () => {
  const fetch = setup({ ...chat, account_id: 'acct_new' })
  expect(await listCheslyMessages({ ...source, mode: null }, chat)).toEqual({ error: 'changed' })
  expect(fetch).toHaveBeenCalledTimes(3)
})
it.each(['Basic plan', 'Token expired', 'Authorization: Basic abc', 'Authorization: Token ab', 'Basic YTpi', apiKey])(
  'distinguishes ordinary prose from credentials %#',
  async (text) => {
    const mock = setup()
    const original = mock.getMockImplementation()!
    mock.mockImplementation((url) =>
      url.includes('/messages?')
        ? Promise.resolve(
            Response.json({ messages: [message, { ...message, id: 'msg_two', text }], next_cursor: null }),
          )
        : original(url),
    )
    const result = await listCheslyMessages(source, chat)
    if (text === 'Basic plan' || text === 'Token expired')
      expect(result).toMatchObject({ data: { rows: [{ text: message.text }, { text }] } })
    else expect(result).toHaveProperty('error')
  },
)
