// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { AppDB } from '../src/db'
import { roleInnerWidth } from '../src/glasses/layout'
import { fits } from '../src/glasses/text'
import { InboxReader } from '../src/lifecycle/inbox-reader'
import { configured } from './helpers/ui'

let reader: InboxReader
let db: AppDB
afterEach(async () => {
  reader?.dispose()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  await db.delete()
})
async function setup(spoken = '取引先。') {
  db = new AppDB(crypto.randomUUID())
  await db.open()
  const owner = { user: 'usr_test', key: 'key_demo', scope: 'read' as const }
  const settings = configured({ chesly: { owner, revision: crypto.randomUUID(), apiKey: 'ck_live_' + 'z'.repeat(32) } })
  const inbox = { id: 'acct_test', network: 'line', display_name: '連絡先', status: 'connected' }
  const chat = {
    id: 'chat_one',
    network: 'line',
    account_id: inbox.id,
    name: '取引先',
    type: 'dm',
    last_message_at: null,
    is_archived: false,
    is_message_request: false,
  }
  const message = {
    id: 'msg_one',
    chat_id: chat.id,
    sender: { name: '自分', is_me: false },
    sent_at: null,
    edited: true,
    truncated: true,
    deleted: false,
    text: '明日の予定 https://example.org/test ' + '会話'.repeat(350),
  }
  const mock = vi.fn(async (url: string, init: RequestInit) => {
    const u = new URL(url)
    switch (u.pathname) {
      case '/v1/me':
        return Response.json({ user: { id: owner.user }, key: { id: owner.key, scope: owner.scope } })
      case '/v1/accounts':
        return Response.json({ accounts: [inbox] })
      case '/v1/chats':
        return Response.json({ chats: [chat], next_cursor: u.searchParams.has('cursor') ? null : 'opaque' })
      case '/v1/chats/chat_one':
        return Response.json(chat)
      case '/v1/chats/chat_one/messages':
        return Response.json({ messages: [message], next_cursor: null })
      default:
        throw Error()
    }
  })
  vi.stubGlobal('fetch', mock)
  const exit = vi.fn()
  const frames: string[] = []
  const verify = vi.fn(async () => true)
  const start = vi.fn(async () => true)
  const stop = vi.fn(async () => true)
  const shutdown = vi.fn(async () => {})
  reader = new InboxReader(
    { db, getSettings: () => settings, settingsCurrent: verify },
    (f) => {
      for (const key of ['main', 'footer'] as const) {
        const text = f.text[key]!
        expect(text.length).toBeLessThanOrEqual(1000)
        expect(text.split('\n').length).toBeLessThanOrEqual(key === 'main' ? 7 : 1)
        for (const line of text.split('\n')) expect(fits(line, roleInnerWidth(f.layout, key))).toBe(true)
      }
      frames.push(f.text.main!)
    },
    exit,
    {
      available: () => true,
      start,
      stop,
      create: (_, emit) => ({
        start: async () => emit({ type: 'final', text: spoken, speaker: 'self', startMs: 0, endMs: 1 }),
        restart: async () => {},
        stop: shutdown,
        droppedFrames: 0,
        push: () => {},
      }),
    },
  )
  const tap = () => reader.input({ kind: 'click' })
  const shows = (s: string) => vi.waitFor(() => expect(frames.at(-1)).toContain(s))
  return { start, stop, shutdown, settings, exit, frames, mock, verify, tap, shows, chat, message, inbox }
}
it('selects each level explicitly, pages locally, and never posts or shows URLs', async () => {
  const { mock, frames, tap, shows, settings } = await setup()
  expect(settings.hub.tools).not.toContain('inbox')
  reader.open()
  expect(mock).not.toHaveBeenCalled()
  tap()
  tap()
  await shows('連絡先')
  expect(mock).toHaveBeenCalledTimes(2)
  tap()
  await shows('取引先')
  expect(mock).toHaveBeenCalledTimes(5)
  reader.input({ kind: 'scrollDown' })
  await shows('次の一覧')
  tap()
  await shows('取引先')
  expect(mock.mock.calls.at(-1)![0]).toContain('cursor=opaque')
  tap()
  await shows('相手 自分')
  expect(frames.at(-1)).toContain('一部省略')
  expect(frames.join('')).not.toContain('明日の予定')
  tap()
  await shows('明日の予定')
  reader.input({ kind: 'scrollDown' })
  await shows('会話')
  reader.input({ kind: 'doubleClick' })
  await shows('編集済み')
  expect(mock.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)
  expect(frames.join('')).not.toMatch(/example|opaque|ck_live/)
})
it.each(['pagehide', 'settings', 'deletion', 'longPress', 'doubleClick'])('discards late reads on %s', async (kind) => {
  const { mock, exit, frames, tap } = await setup()
  let release!: (r: Response) => void
  const pending = new Promise<Response>((resolve) => {
    release = resolve
  })
  mock.mockImplementationOnce(() => pending)
  reader.open()
  tap()
  await vi.waitFor(() => expect(mock).toHaveBeenCalledOnce())
  if (kind === 'pagehide') window.dispatchEvent(new Event('pagehide'))
  else if (kind === 'settings') reader.settingsChanged()
  else if (kind === 'deletion') await db.deletion.put({ scope: 'all', id: 'test' })
  else reader.input({ kind: kind === 'longPress' ? 'longPress' : 'doubleClick' })
  await vi.waitFor(() => expect(exit).toHaveBeenCalledOnce())
  expect(mock.mock.calls[0]![1].signal?.aborted).toBe(true)
  const n = frames.length
  release(Response.json({}))
  await pending
  reader.draw()
  expect(frames).toHaveLength(n)
})
it('fails closed before a request on stale settings', async () => {
  const { verify, tap, frames, mock } = await setup()
  verify.mockResolvedValue(false)
  reader.open()
  tap()
  await vi.waitFor(() => expect(frames.at(-1)).toContain('失敗'))
  expect(mock).not.toHaveBeenCalled()
})
it('expires without a gesture', async () => {
  const { exit } = await setup()
  vi.useFakeTimers()
  reader.open()
  vi.advanceTimersByTime(300000)
  expect(exit).toHaveBeenCalledOnce()
})
it('keeps the account suffix visible even on the widest network', async () => {
  const { tap, shows, chat, inbox, frames } = await setup()
  chat.network = inbox.network = 'W'.repeat(29)
  chat.account_id = inbox.id = 'acct_WWWWWWWW'
  reader.open()
  tap()
  await shows('連絡先')
  expect(frames.at(-1)).toContain('\nWWWWWWWW\n連絡先')
  tap()
  await shows('取引先')
  expect(frames.at(-1)).toContain('\nWWWWWWWW\n連絡先')
})
it('marks an entirely excluded chat page and keeps navigation', async () => {
  const { tap, shows, chat, frames } = await setup()
  chat.is_archived = true
  reader.open()
  tap()
  await shows('連絡先')
  tap()
  await shows('次の一覧')
  expect(frames.at(-1)).toContain('未表示あり')
  tap()
  await shows('表示できる項目')
  expect(frames.at(-1)).toContain('未表示あり')
})
it('marks a deleted-only message page with more results', async () => {
  const { tap, shows, message, mock, frames } = await setup()
  message.deleted = true
  const get = mock.getMockImplementation()!
  mock.mockImplementation(async (url, init) =>
    new URL(url).pathname.endsWith('/messages')
      ? Response.json({ messages: [message], next_cursor: 'opaque' })
      : get(url, init),
  )
  reader.open()
  tap()
  await shows('連絡先')
  tap()
  await shows('取引先')
  tap()
  await shows('表示できる項目')
  expect(frames.at(-1)).toContain('未表示あり')
})
it('reports a changed chat and returns to a fresh prompt without fetching', async () => {
  const { tap, shows, chat, mock, exit } = await setup()
  reader.open()
  tap()
  await shows('連絡先')
  tap()
  await shows('取引先')
  chat.name = '変更後'
  tap()
  await shows('変更')
  const count = mock.mock.calls.length
  reader.input({ kind: 'doubleClick' })
  await shows('タップで取得')
  expect(exit).not.toHaveBeenCalled()
  expect(mock).toHaveBeenCalledTimes(count)
  expect(mock.mock.calls.some(([url]) => url.includes('/messages'))).toBe(false)
})
async function filterPrompt(text?: string) {
  const a = await setup(text)
  reader.open()
  a.tap()
  await a.shows('連絡先')
  a.tap()
  await a.shows('取引先')
  reader.input({ kind: 'scrollUp' })
  await a.shows('音声認識先')
  expect(a.start).not.toHaveBeenCalled()
  return a
}
it.each(['取引先。', 'ＣＨＡＴ＿ＯＮＥ！'])(
  'requires separate filter and message confirmation for %s',
  async (text) => {
    const { tap, shows, mock, stop, shutdown } = await filterPrompt(text)
    tap()
    await shows('録音中')
    tap()
    await shows('1件')
    expect(stop).toHaveBeenCalledOnce()
    expect(shutdown).toHaveBeenCalledOnce()
    tap()
    await shows('タップで本文')
    expect(mock).toHaveBeenCalledTimes(5)
    reader.input({ kind: 'doubleClick' })
    await shows('上 音声検索')
  },
)
it.each(['別人', 'https://example.org', '名前'.repeat(50)])(
  'does not open on missing or unsafe query %s',
  async (text) => {
    const { tap, shows, mock } = await filterPrompt(text)
    tap()
    await shows('録音中')
    tap()
    await shows(text === '別人' ? '0件' : '短い検索語')
    tap()
    expect(mock).toHaveBeenCalledTimes(5)
  },
)
it('cancels active search on pagehide', async () => {
  const { tap, shows, stop, shutdown, exit } = await filterPrompt()
  tap()
  await shows('録音中')
  window.dispatchEvent(new Event('pagehide'))
  expect(exit).toHaveBeenCalledOnce()
  expect(stop).toHaveBeenCalledOnce()
  expect(shutdown).toHaveBeenCalledOnce()
})
it('checks persisted permission before capture', async () => {
  const { tap, verify, start, exit } = await filterPrompt()
  verify.mockResolvedValue(false)
  tap()
  await vi.waitFor(() => expect(exit).toHaveBeenCalledOnce())
  expect(start).not.toHaveBeenCalled()
})
it('does not connect recognition before mic opens and allows immediate cancellation', async () => {
  const { tap, start, stop, shutdown, frames } = await filterPrompt()
  let release!: (ok: boolean) => void
  start.mockReturnValueOnce(
    new Promise((resolve) => {
      release = resolve
    }),
  )
  tap()
  await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())
  expect(frames.at(-1)).toContain('準備中')
  tap()
  release(true)
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce())
  expect(shutdown).not.toHaveBeenCalled()
  expect(frames.join('')).not.toContain('録音中')
})
it('does not start recognition when microphone fails', async () => {
  const { tap, start, shutdown, shows } = await filterPrompt()
  start.mockResolvedValueOnce(false)
  tap()
  await shows('失敗')
  expect(shutdown).not.toHaveBeenCalled()
})
it('marks even zero results as incomplete when the list has another page', async () => {
  const { tap, shows, frames } = await filterPrompt('別人')
  tap()
  await shows('録音中')
  tap()
  await shows('0件')
  expect(frames.at(-1)).toContain('未表示あり')
})
it('blocks mic activation when the notice is masked', async () => {
  const { tap, settings, start, verify, frames } = await filterPrompt()
  settings.search.tavily.apiKey = '20秒'
  reader.draw()
  expect(frames.at(-1)).not.toContain('20秒')
  verify.mockClear()
  tap()
  expect(verify).not.toHaveBeenCalled()
  expect(start).not.toHaveBeenCalled()
})
it('ignores late mic readiness from a cancelled attempt while retrying', async () => {
  const { tap, start, stop, shows, frames } = await filterPrompt()
  let ready!: (ok: boolean) => void
  start.mockReturnValueOnce(
    new Promise((resolve) => {
      ready = resolve
    }),
  )
  tap()
  await shows('準備中')
  tap()
  await shows('失敗')
  reader.input({ kind: 'doubleClick' })
  reader.input({ kind: 'scrollUp' })
  tap()
  await shows('録音中')
  ready(true)
  await Promise.resolve()
  tap()
  await shows('1件')
  expect(stop).toHaveBeenCalledTimes(2)
  expect(frames.filter((s) => s.includes('録音中'))).toHaveLength(1)
})
it('does not expose results or restart until microphone shutdown succeeds', async () => {
  const { tap, start, stop, shows, exit, frames } = await filterPrompt()
  let stopped!: (ok: boolean) => void
  stop.mockReturnValueOnce(
    new Promise((resolve) => {
      stopped = resolve
    }),
  )
  tap()
  await shows('録音中')
  tap()
  await shows('終了中')
  tap()
  stopped(false)
  await vi.waitFor(() => expect(exit).toHaveBeenCalledOnce())
  expect(start).toHaveBeenCalledOnce()
  expect(stop).toHaveBeenCalledOnce()
  expect(frames.join('')).not.toContain('検索結果')
})
