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
  last_message_at: '2020-01-01T00:00:00Z',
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

import { Agenda } from '../src/agenda'
import { readPrimary } from '../src/calendar'
import { chatPage } from '../src/chesly-messages'
import { matches } from '../src/ui/chesly-match'

async function open(live = false, agenda?: Agenda, chats = [chat], cursor: string | null = null, full = false) {
  const accountOwner = { ...owner, scope: full ? ('full' as const) : owner.scope }
  const network = chats[0]!.network
  const mock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST')
      return Response.json(
        {
          ...message,
          id: 'msg_2',
          reply_to: message.id,
          text: '了解',
          sender: { is_me: true },
          truncated: false,
          delivery: { status: 'queued' },
        },
        { status: 201 },
      )
    const path = new URL(url).pathname
    if (path === '/v1/me')
      return Response.json({ user: { id: owner.user }, key: { id: owner.key, scope: accountOwner.scope } })
    if (path === '/v1/accounts')
      return Response.json({
        accounts: [
          ...(live ? [{ id: 'acct_x', network: 'email', status: 'connected', display_name: '選択外' }] : []),
          { id: 'acct_a', network, status: 'connected', display_name: 'メール' },
        ],
      })
    if (path === '/v1/chats') {
      const after = new URL(url).searchParams.get('cursor')
      if (after === 'excluded') return Response.json({ chats: [{ ...chat, is_archived: true }], next_cursor: 'last' })
      if (after)
        return Response.json({
          chats: [
            { ...chat, id: 'chat_2', name: '旧友' },
            { ...chat, id: 'chat_3' },
          ],
          next_cursor: null,
        })
      return Response.json({ chats, next_cursor: cursor })
    }
    if (path === '/v1/chats/chat_1') return Response.json({ ...chat, network })
    if (path === '/v1/chats/chat_1/messages')
      return Response.json({ messages: [full ? { ...message, truncated: false } : message], next_cursor: null })
    throw Error()
  })
  vi.stubGlobal('fetch', mock)
  const h = await harness(configured({ chesly: { apiKey, owner: accountOwner, revision } }), '9.9.9', agenda)
  if (live) {
    const store = h.store.forScreens(() => true)
    const { settings, modes } = store.get()
    const mode = modes.find((m) => m.id === 'conversation')!
    const consent = crypto.randomUUID()
    await store.setInboxes(
      settings,
      mode,
      { name: mode.name, mode: mode.id, consent, revision, accounts: [{ id: 'acct_a', network }] },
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

it.each(['send', 'brief', 'changed', 'cancel', 'hidden', 'revoked', 'pending', 'double', 'late', 'disconnect'])(
  'asks only after explicit approval %s',
  async (kind) => {
    const { h, mock } = await open(true)
    const ask = vi
      .fn<NonNullable<typeof h.env.controller.askPhone>>()
      .mockResolvedValue({ turn: { question: 'いつ', answer: { text: '翌日です' } } })
    h.env.controller.askPhone = ask
    await click($('ion-item[button]'))
    await vi.waitFor(() => expect(top().textContent).toContain(message.text))
    const before = mock.mock.calls.length
    await click(byText(kind === 'brief' ? '会議前に本文を要約' : '本文を選んで質問', 'ion-button'))
    expect(mock).toHaveBeenCalledTimes(before)
    expect(top().textContent).toContain('質問に使う本文を選んでください')
    await ion($('ion-checkbox'), 'ionChange', { checked: true })
    if (kind !== 'brief') await input($('ion-textarea[label="本文への質問"]'), 'いつ')
    await click(byText('送信内容を確認', 'ion-button'))
    expect(ask).not.toHaveBeenCalled()
    if (kind === 'brief') expect(top().textContent).toContain('当日確認したい質問')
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
      if (kind === 'brief') expect(request.question).toContain('合意済みのこと')
      expect(request.inbox?.excerpts).toStrictEqual([
        { text: message.text, self: false, truncated: true, edited: false },
      ])
      expect(request.previous).toEqual([])
      expect(request.save).toBeUndefined()
    }
  },
)

it.each(['save', 'double', 'duplicate', 'changed', 'partial', 'dismiss', 'edit', 'pending', 'due'])(
  'adds one reviewed task %s',
  async (kind) => {
    const { h, mock } = await open(true)
    const original = mock.getMockImplementation()!
    const due = kind === 'due' ? '2027-04-30' : null
    let text = (due ?? '') + 'お願いします'
    mock.mockImplementation((url) =>
      url.includes('/messages?')
        ? Promise.resolve(
            Response.json({ messages: [{ ...message, text, truncated: kind === 'partial' }], next_cursor: null }),
          )
        : original(url),
    )
    const ask = vi.fn<NonNullable<typeof h.env.controller.askPhone>>().mockResolvedValue({
      turn: { question: 'やること', answer: { text: '候補1件' } },
      suggestions: [{ title: '資料を送る', kind: 'request', source: 1, quote: text, due }],
    })
    h.env.controller.askPhone = ask
    await click($('ion-item[button]'))
    await vi.waitFor(() => expect(top().textContent).toContain(text))
    await click(byText('やることの候補を探す', 'ion-button'))
    await ion($('ion-checkbox'), 'ionChange', { checked: true })
    if (kind === 'partial') {
      expect(top().textContent).toContain('省略のない')
      expect(ask).not.toHaveBeenCalled()
      return
    }
    await click(byText('送信内容を確認', 'ion-button'))
    expect(ask).not.toHaveBeenCalled()
    await click(byText('この内容で候補を抽出', 'ion-button'))
    await vi.waitFor(() => expect(top().textContent).toContain('このやることを追加'))
    expect(ask.mock.calls[0]![0].inbox?.tasks).toBe('email')
    expect(await h.db.tasks.count()).toBe(0)
    if (kind === 'dismiss') {
      await click(byText('候補を閉じる', 'ion-button'))
      expect(await h.db.tasks.count()).toBe(0)
      return
    }
    if (kind === 'duplicate')
      await h.db.tasks.add({
        id: crypto.randomUUID(),
        createdAt: Date.now(),
        status: 'open',
        title: '資料を送る',
        due: null,
        category: '個人',
        urgent: false,
        revision: 1,
      })
    if (kind === 'due') expect(($('input[type="date"]') as HTMLInputElement).value).toBe(due)
    if (kind === 'edit') await input($('ion-input[label="やること"]'), '資料の準備')
    if (kind === 'changed') text = '取消'
    const btn = byText('このやることを追加', 'ion-button')
    if (kind === 'pending') {
      const state = h.env.store.get()
      const read = vi.spyOn(h.env.store, 'get').mockReturnValue({ ...state, pendingAI: true })
      try {
        await click(btn)
        expect(top().textContent).toContain('追加を中止')
        expect(await h.db.tasks.count()).toBe(0)
      } finally {
        read.mockRestore()
      }
      return
    }
    if (kind === 'double') await Promise.all([click(btn), click(btn)])
    else await click(btn)
    await vi.waitFor(() =>
      expect(top().textContent).toContain(
        kind === 'changed' ? '追加を中止' : kind === 'duplicate' ? '同じ件名' : '追加済み',
      ),
    )
    const rows = await h.db.tasks.toArray()
    expect(rows).toHaveLength(kind === 'changed' ? 0 : 1)
    if (rows.length) expect(rows[0]?.due).toBe(due)
    if (rows.length) expect(rows[0]?.title).toBe(kind === 'edit' ? '資料の準備' : '資料を送る')
    expect(JSON.stringify(rows)).not.toContain('お願いします')
  },
)

async function meeting(names: string[]) {
  const now = Date.now()
  const start = now + 600000
  const item = {
    start: { dateTime: new Date(start).toISOString() },
    end: { dateTime: new Date(start + 60000).toISOString() },
    attendees: names.map((displayName) => ({ displayName })),
  }
  vi.stubGlobal('fetch', async () => Response.json({ items: [item] }))
  const events = await readPrimary('fixture', now, start + 60000, new AbortController().signal)
  return { phase: 'ready' as const, events, now }
}
it('requires a unique complete name and one imminent start', async () => {
  const row = { ...chat, type: 'dm' as const, name: 'カ\u3099イド' }
  const snapshot = await meeting(['ガイド'])
  const { now, events } = snapshot
  expect(matches(snapshot, [row], now)?.candidates).toEqual([row])
  expect(matches({ ...snapshot, now: now - 1 }, [row], now - 1)).toBeUndefined()
  expect(matches(snapshot, [row], now + 600000)).toBeUndefined()
  expect(matches({ ...snapshot, events: [...events, { ...events[0]! }] }, [row], now)).toBeUndefined()
  expect(matches(snapshot, [row, { ...row, id: 'chat_b', name: 'ガイド' }], now)?.candidates).toEqual([])
  for (const names of [['ガイド', 'ガイド'], ['ガイド\n'], ['ガイドさん'], ['ガイド@invalid'], ['ガイド\u200B']]) {
    const s = await meeting(names)
    expect(matches(s, [row], s.now)?.candidates).toEqual([])
  }
  for (const change of [
    { type: 'group' as const },
    { last_message_at: null },
    { last_message_at: '2099-01-01T00:00:00Z' },
  ])
    expect(matches(snapshot, [{ ...row, ...change }], now)?.candidates).toEqual([])
})
it.each(['confirm', 'expired', 'close'])('keeps meeting matches local until confirmation %s', async (kind) => {
  const snapshot = await meeting(['連絡'])
  const agenda = new Agenda()
  vi.spyOn(agenda, 'generation', 'get').mockReturnValue(revision)
  const read = vi.spyOn(agenda, 'snapshot').mockReturnValue(snapshot)
  const { mock } = await open(false, agenda)
  const event = snapshot.events[0]!
  expect(agenda.hasSuggestion(event)).toBe(false)
  await click(byText('会議前の照合を有効にする', 'ion-button'))
  expect(agenda.hasSuggestion(event)).toBe(true)
  expect(mock).toHaveBeenCalledTimes(5)
  if (kind === 'close') await click(byText('照合をやめる', 'ion-button'))
  else {
    if (kind === 'expired') read.mockReturnValue({ ...snapshot, events: [] })
    await click(byText('相手を確認して本文を取得', 'ion-button'))
  }
  expect(agenda.hasSuggestion(event)).toBe(false)
  if (kind === 'confirm') await vi.waitFor(() => expect(top().textContent).toContain(message.text))
  expect(mock).toHaveBeenCalledTimes(kind === 'confirm' ? 9 : 5)
  vi.restoreAllMocks()
})

it('checks raw labels and excludes only the affected participant', async () => {
  const s = await meeting(['連絡', '担当@example.invalid', '別人\t'])
  const list = (name: string) =>
    chatPage(
      { chats: [{ ...chat, name }], next_cursor: null },
      { id: chat.account_id, network: chat.network },
      () => false,
    ).rows
  expect(matches(s, list('連絡'), s.now)?.candidates).toHaveLength(1)
  for (const name of ['\n連絡\t', '別人']) expect(matches(s, list(name), s.now)?.candidates).toEqual([])
})

import { cancelOffer, continueOffer, continuing } from '../src/ui/chesly-offer'

it.each(['hide', 'settings', 'delete', 'stop', 'race', 'session'])(
  'continues local meeting offer until %s',
  async (kind) => {
    const snapshot = await meeting(['連絡'])
    const agenda = new Agenda()
    vi.spyOn(agenda, 'generation', 'get').mockReturnValue(revision)
    vi.spyOn(agenda, 'snapshot').mockReturnValue(snapshot)
    const { h, mock } = await open(false, agenda)
    const event = snapshot.events[0]!
    await click(byText('会議前の照合を有効にする', 'ion-button'))
    const button = byText('次の予定まで照合を続けて一覧を閉じる', 'ion-button')
    if (kind === 'race') {
      let release!: (v: boolean) => void
      vi.spyOn(h.env.store, 'verifyChesly').mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve
          }),
      )
      await click(button)
      await click(byText('照合をやめる', 'ion-button'))
      release(true)
      await settle()
    } else {
      await click(button)
      await vi.waitFor(() => expect(continuing(agenda)).toBe(true))
      expect(agenda.hasSuggestion(event)).toBe(true)
      expect(top().textContent).not.toContain('chat_1')
      if (kind === 'hide') window.dispatchEvent(new Event('pagehide'))
      if (kind === 'settings') await h.store.update((s) => ({ ...s, privateMode: true }))
      if (kind === 'delete') await h.db.deletion.put({ scope: 'all', id: 'test' })
      if (kind === 'session') await h.controller.startSession({ modeId: 'conversation', mic: 'phone' })
      if (kind === 'stop') {
        h.env.nav.selectTab('home')
        await settle()
        expect(top().textContent).toContain('会議前の要約候補があります')
        await click(byText('受信箱の照合を解除', 'ion-button'))
      }
    }
    await vi.waitFor(() => expect(continuing(agenda)).toBe(false))
    expect(agenda.hasSuggestion(event)).toBe(false)
    expect(mock).toHaveBeenCalledTimes(5)
    vi.restoreAllMocks()
  },
)
it('offers at ten minutes only for the original event', async () => {
  const first = await meeting(['連絡'])
  const snapshot = { ...first, now: first.now - 60000 }
  let now = snapshot.now
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const agenda = new Agenda()
  vi.spyOn(agenda, 'generation', 'get').mockReturnValue(revision)
  vi.spyOn(agenda, 'snapshot').mockReturnValue(snapshot)
  const { h, mock } = await open(false, agenda)
  const event = snapshot.events[0]!
  await click(byText('会議前の照合を有効にする', 'ion-button'))
  await click(byText('次の予定まで照合を続けて一覧を閉じる', 'ion-button'))
  await vi.waitFor(() => expect(continuing(agenda)).toBe(true))
  expect(agenda.hasSuggestion(event)).toBe(false)
  now += 60000
  expect(agenda.hasSuggestion(event)).toBe(true)
  expect(agenda.hasSuggestion({ ...event })).toBe(false)
  now = event.start
  expect(agenda.hasSuggestion(event)).toBe(false)
  await h.db.deletion.put({ scope: 'all', id: 'expire' })
  await vi.waitFor(() => expect(continuing(agenda)).toBe(false))
  expect(mock).toHaveBeenCalledTimes(5)
  vi.restoreAllMocks()
})

it('retains only eligible labels and permits a clock tick without changing meetings', async () => {
  const snapshot = await meeting(['連絡'])
  const agenda = new Agenda()
  vi.spyOn(agenda, 'generation', 'get').mockReturnValue(revision)
  vi.spyOn(agenda, 'snapshot').mockReturnValue({ ...snapshot })
  const { h } = await open(false, agenda)
  const offer = (name: string) => continueOffer(h.env, agenda, [{ ...chat, name, type: 'dm' }], snapshot.events[0]!)
  for (const name of ['李', 'a@example.invalid', '担当＠example.invalid', '担当\u200B', '連'.repeat(201)])
    expect(offer(name)).toBe(false)
  expect(offer('連絡')).toBe(true)
  cancelOffer(agenda)
  vi.restoreAllMocks()
})

it.each(['phone', 'live', 'discard', 'exit', 'cancel', 'preset', 'tasks'])(
  'holds dictated thread questions for explicit review: %s',
  async (kind) => {
    const live = kind === 'live'
    const { h, mock } = await open(live)
    const ask = vi.fn().mockResolvedValue({ turn: { question: '修正後', answer: { text: '回答です' } } })
    h.env.controller.askPhone = ask
    let finish!: () => void
    const result = new Promise<{ text: string }>((resolve) => {
      finish = () => resolve({ text: '聞き取り結果' })
    })
    const cancel = vi.fn()
    const voice = vi.fn(() => ({ finish, cancel, result }))
    h.env.controller.dictatePhone = voice
    h.env.controller.dictate = voice
    await click($('ion-item[button]'))
    await vi.waitFor(() => expect(top().textContent).toContain(message.text))
    const count = mock.mock.calls.length
    await click(
      byText(
        kind === 'tasks' ? 'やることの候補を探す' : kind === 'preset' ? '会議前に本文を要約' : '本文を選んで質問',
        'ion-button',
      ),
    )
    if (kind === 'tasks') {
      expect(top().querySelector('[data-testid=begin-voice]')).toBeNull()
      return
    }
    const begin = $('[data-testid=begin-voice]')
    await click(begin)
    expect(voice).not.toHaveBeenCalled()
    await ion($('ion-checkbox'), 'ionChange', { checked: true })
    const field = $('ion-textarea[label="本文への質問"]')
    await input(field, '元の質問')
    await click(begin)
    if (live) expect(voice).toHaveBeenCalledWith(h.controller.getState().live!.id, 'phone')
    else expect(voice).toHaveBeenCalledWith()
    expect(voice).toHaveBeenCalledOnce()
    if (kind === 'exit' || kind === 'cancel') {
      if (kind === 'exit') window.dispatchEvent(new Event('pagehide'))
      else await click(byText('質問をやめる', 'ion-button'))
      await settle()
      expect(cancel).toHaveBeenCalledOnce()
      finish()
      await settle()
      expect(top().textContent).not.toContain('聞き取り結果')
      expect(ask).not.toHaveBeenCalled()
      return
    }
    await click(byText('話し終えた', 'ion-button'))
    await vi.waitFor(() => expect(top().textContent).toContain('聞き取り結果'))
    await click(byText('送信内容を確認', 'ion-button'))
    expect(top().textContent).not.toContain('この内容でAIに質問')
    await ion($('ion-checkbox'), 'ionChange', { checked: false })
    await click(kind === 'discard' ? byText('破棄', 'ion-button') : $('[data-testid=use-voice]'))
    expect((field as HTMLIonTextareaElement).value).toBe(kind === 'discard' ? '元の質問' : '聞き取り結果')
    await input(field, '修正後')
    await click(byText('送信内容を確認', 'ion-button'))
    expect(top().textContent).toContain('修正後')
    expect(top().textContent).toContain(message.text)
    expect(ask).not.toHaveBeenCalled()
    expect(mock).toHaveBeenCalledTimes(count)
    await click(byText('この内容でAIに質問', 'ion-button'))
    await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce())
    expect(ask.mock.calls[0]?.[0].question).toBe('修正後')
  },
)

it('filters only loaded chats and keeps same-name candidates distinct', async () => {
  const { mock } = await open(false, undefined, [
    chat,
    { ...chat, id: 'chat_2', type: 'group' },
    { ...chat, id: 'chat_3', name: '別の連絡先' },
  ])
  const field = $('ion-input[label="チャット名またはID"]')
  await input(field, '該当なし')
  expect(top().textContent).toContain('一致するチャットはありません')
  await input(field, 'ＣＨＡＴ＿２')
  expect(top().textContent).toContain('chat_2')
  expect(top().textContent).not.toContain('chat_1')
  await input(field, '連 絡')
  expect(top().querySelectorAll('ion-item[button]')).toHaveLength(3)
  expect(top().textContent).toContain('グループ')
  await click(byText('絞り込みを解除', 'ion-button'))
  expect(mock).toHaveBeenCalledTimes(5)
})
it.each(['apply', '．', '｡', 'discard', 'hide', 'refresh', 'live'])(
  'reviews spoken chat filters before opening: %s',
  async (kind) => {
    const { h, mock } = await open(kind === 'live', undefined, [chat, { ...chat, id: 'chat_2', name: '雑談' }])
    const spoken = '連絡' + (kind === '．' || kind === '｡' ? kind : '。')
    let finish!: () => void
    const result = new Promise<{ text: string }>((resolve) => {
      finish = () => resolve({ text: spoken })
    })
    const cancel = vi.fn()
    const voice = vi.fn(() => ({ finish, cancel, result }))
    h.env.controller.dictatePhone = voice
    h.env.controller.dictate = voice
    const field = $('ion-input[label="チャット名またはID"]')
    await input(field, '雑談')
    await click($('[data-testid=begin-voice]'))
    expect(voice).toHaveBeenCalledOnce()
    if (kind === 'hide' || kind === 'refresh') {
      if (kind === 'hide') window.dispatchEvent(new Event('pagehide'))
      else await click(byText('受信箱の一覧を再取得', 'ion-button'))
      await settle()
      expect(cancel).toHaveBeenCalledOnce()
      finish()
      await settle()
      expect(top().textContent).not.toContain(spoken)
      expect(top().querySelector('[data-testid=voice-chat-filter]')).toBeNull()
      return
    }
    await click(byText('話し終えた', 'ion-button'))
    await vi.waitFor(() => expect(top().textContent).toContain(spoken))
    await click($('ion-item[button]'))
    expect(mock).toHaveBeenCalledTimes(5)
    await click(kind === 'discard' ? byText('破棄', 'ion-button') : $('[data-testid=use-voice]'))
    expect(mock).toHaveBeenCalledTimes(5)
    if (kind === 'discard') {
      expect(top().textContent).toContain('chat_2')
      expect(top().textContent).not.toContain('chat_1')
      return
    }
    expect(top().textContent).toContain('chat_1')
    expect(top().textContent).not.toContain('chat_2')
    await click($('ion-item[button]'))
    await vi.waitFor(() => expect(top().textContent).toContain(message.text))
    expect(mock).toHaveBeenCalledTimes(9)
  },
)

const advanceChats = () => click(byText('次のチャット一覧を取得', 'ion-button'))
it.each(['a+b&account_id=other#?', 'excluded'])(
  'pages only within the selected inbox, retaining a local filter: %s',
  async (cursor) => {
    const { mock } = await open(true, undefined, [chat], cursor)
    expect(top().textContent).not.toContain(cursor)
    await input($('ion-input[label="チャット名またはID"]'), '旧友')
    await advanceChats()
    await vi.waitFor(() => expect(top().textContent).toContain('2ページ目'))
    expect(mock.mock.calls.slice(5).map(([url]) => new URL(url).pathname)).toEqual([
      '/v1/me',
      '/v1/accounts',
      '/v1/chats',
    ])
    expect([...new URL(mock.mock.calls[7]![0]).searchParams]).toEqual([
      ['account_id', 'acct_a'],
      ['network', 'email'],
      ['archived', 'false'],
      ['limit', '50'],
      ['cursor', cursor],
    ])
    if (cursor === 'excluded') {
      expect(top().textContent).toContain('表示できる項目がありません')
      await advanceChats()
      await vi.waitFor(() => expect(top().textContent).toContain('3ページ目'))
    }
    expect(top().textContent).toContain('chat_2')
    expect(top().textContent).not.toContain('chat_1')
    expect(top().textContent).not.toContain('chat_3')
    expect(top().textContent).not.toContain('次のチャット一覧を取得')
    expect(mock).toHaveBeenCalledTimes(cursor === 'excluded' ? 11 : 8)
  },
)
it('never forwards a credential as cursor', async () => {
  const { mock } = await open(false, undefined, [chat], apiKey)
  await advanceChats()
  await vi.waitFor(() => expect(top().textContent).toContain('安全に表示できない'))
  expect(mock.mock.calls.some(([url]) => url.includes(apiKey))).toBe(false)
})
it('locks paging during dictation and drops the cursor on revocation', async () => {
  const { mock, h } = await open(true, undefined, [chat], 'opaque')
  h.env.controller.dictate = vi.fn(() => ({ finish: vi.fn(), cancel: vi.fn(), result: new Promise<never>(() => {}) }))
  await click($('[data-testid=begin-voice]'))
  await advanceChats()
  expect(mock).toHaveBeenCalledTimes(5)
  await h.db.modes.update(h.controller.getState().live!.mode.id, { inboxes: undefined })
  await vi.waitFor(() => expect(top().textContent).not.toContain('次のチャット一覧を取得'))
  expect(mock).toHaveBeenCalledTimes(5)
})
it('shows meeting matching scope on the last page', async () => {
  const agenda = new Agenda()
  vi.spyOn(agenda, 'generation', 'get').mockReturnValue(revision)
  vi.spyOn(agenda, 'snapshot').mockReturnValue(await meeting(['別人']))
  const { mock } = await open(false, agenda, [chat], 'last')
  await advanceChats()
  await vi.waitFor(() => expect(top().textContent).toContain('2ページ目'))
  await click(byText('会議前の照合を有効にする', 'ion-button'))
  expect(top().textContent).toContain('2ページ目だけを照合')
  expect(mock).toHaveBeenCalledTimes(8)
})
it('blocks a cursor that URL encoding would change', async () => {
  const { mock } = await open(false, undefined, [chat], 'abc\ud800')
  await advanceChats()
  await vi.waitFor(() => expect(top().textContent).toContain('安全に表示できない'))
  expect(mock).toHaveBeenCalledTimes(7)
})

const replyButton = (name: string) => byText(name, 'ion-button')
const yes = 'はい、この相手に返信を送信'
const previewReply = '宛先と返信を確認'
it.each(['typed', 'voice', 'live', 'edit', 'unknown', 'exit', 'changed'])(
  'requires explicit DM approval %s',
  async (kind) => {
    const { h, mock } = await open(kind === 'live', undefined, [{ ...chat, network: 'line' }], null, true)
    await click($('ion-item[button]'))
    await vi.waitFor(() => expect(top().textContent).toContain('返信を書く'))
    await click(replyButton('返信を書く'))
    const posts = () => mock.mock.calls.filter(([, init]) => init?.method === 'POST')
    await input($('ion-textarea[label="返信の下書き"]'), '了解')
    if (kind === 'voice' || kind === 'live') {
      let finish!: () => void
      const result = new Promise<{ text: string }>((resolve) => {
        finish = () => resolve({ text: '音声の下書き' })
      })
      const voice = vi.fn(() => ({ finish, result, cancel: vi.fn() }))
      h.env.controller.dictatePhone = voice
      h.env.controller.dictate = voice
      await click(replyButton('返信を音声入力'))
      await click(replyButton('話し終えた'))
      await vi.waitFor(() => expect(top().textContent).toContain('音声の下書き'))
      await click(replyButton(previewReply))
      expect(top().textContent).not.toContain(yes)
      await click($('[data-testid=use-voice]'))
      await click(replyButton(previewReply))
      expect(top().textContent).toContain('音声の下書き')
      await click(replyButton('下書きに戻る'))
      await input($('ion-textarea[label="返信の下書き"]'), '了解')
    }
    await click(replyButton(previewReply))
    for (const label of ['acct_a', 'chat_1', '送信者', message.text, '了解']) expect(top().textContent).toContain(label)
    await click(replyButton(yes))
    expect(mock).toHaveBeenCalledTimes(9)
    await ion($('ion-checkbox'), 'ionChange', { checked: true })
    if (kind === 'edit') {
      await click(replyButton('下書きに戻る'))
      await click(replyButton(previewReply))
      await click(replyButton(yes))
      expect(mock).toHaveBeenCalledTimes(9)
      await click(replyButton('下書きに戻る'))
      await click(replyButton('返信を破棄'))
      expect(top().textContent).toContain('返信を書く')
      return
    }
    const button = replyButton(yes)
    if (kind === 'exit') {
      window.dispatchEvent(new Event('pagehide'))
      await settle()
      await click(button)
      expect(posts()).toHaveLength(0)
      expect(top().textContent).not.toContain('了解')
      return
    }
    const original = mock.getMockImplementation()!
    mock.mockImplementation(async (url, init) => {
      if (kind === 'unknown' && init?.method === 'POST') throw Error('offline')
      if (kind === 'changed' && url.includes('messages?')) return Response.json({ messages: [], next_cursor: null })
      return original(url, init)
    })
    button.click()
    button.click()
    await vi.waitFor(() =>
      expect(top().textContent).toContain(
        kind === 'unknown' ? '送信結果が不明' : kind === 'changed' ? '送信していません' : '返信を受け付けました',
      ),
    )
    expect(posts()).toHaveLength(kind === 'changed' ? 0 : 1)
    expect(top().textContent).not.toContain(yes)
  },
)
it.each(['chat', 'sender', 'empty', 'group', 'self', 'email', 'partial', 'read'])(
  'hides reply entry before dictation for %s',
  async (kind) => {
    const target = {
      ...chat,
      network: kind === 'email' ? 'email' : 'line',
      name: kind === 'chat' ? '\u3164' : chat.name,
      type: kind === 'group' ? 'group' : 'dm',
    }
    const { mock } = await open(false, undefined, [target], null, kind !== 'read')
    const get = mock.getMockImplementation()!
    mock.mockImplementation(async (url, init) => {
      if (url.endsWith('/chat_1')) return Response.json(target)
      if (url.includes('/messages?'))
        return Response.json({
          messages: [
            {
              ...message,
              truncated: kind === 'partial',
              sender: { is_me: kind === 'self', name: kind === 'sender' ? '\u3164' : kind === 'empty' ? '' : '相手' },
            },
          ],
          next_cursor: null,
        })
      return get(url, init)
    })
    await click($('ion-item[button]'))
    await vi.waitFor(() => expect(top().textContent).toContain(message.text))
    expect(top().textContent).not.toContain('返信を書く')
  },
)

it.each(['email', 'group', 'denied', 'exit', 'voice', 'failure'])(
  'keeps manual replies local and copies only approved text %s',
  async (kind) => {
    const target = kind === 'group' ? { ...chat, type: 'group', network: 'line' } : chat
    const { h, mock } = await open(false, undefined, [target], null, kind === 'group')
    const get = mock.getMockImplementation()!
    mock.mockImplementation(async (url, init) => (url.endsWith('/chat_1') ? Response.json(target) : get(url, init)))
    await click($('ion-item[button]'))
    await vi.waitFor(() => expect(top().textContent).toContain('下書きのみ'))
    const writeText = vi.fn(async (_text: string) => {
      if (kind === 'failure') throw Error('internal')
    })
    const prior = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    try {
      await click(replyButton('下書きのみ'))
      expect(top().textContent).not.toContain(yes)
      const field = $('ion-textarea[label="返信の下書き"]')
      await input(field, apiKey)
      await click(replyButton('コピー内容を確認'))
      expect(top().textContent).not.toContain('下書きだけをコピー')
      await input(field, '下書きです')
      if (kind === 'voice') {
        let finish!: () => void
        const result = new Promise<{ text: string }>((resolve) => {
          finish = () => resolve({ text: '声で入力' })
        })
        h.env.controller.dictatePhone = vi.fn(() => ({ finish, result, cancel: vi.fn() }))
        await click(replyButton('返信を音声入力'))
        await click(replyButton('話し終えた'))
        await vi.waitFor(() => expect(top().textContent).toContain('声で入力'))
        await click(replyButton('コピー内容を確認'))
        expect(top().textContent).not.toContain('下書きだけをコピー')
        await click($('[data-testid=use-voice]'))
      }
      await click(replyButton('コピー内容を確認'))
      expect(writeText).not.toHaveBeenCalled()
      const button = replyButton('下書きだけをコピー')
      if (kind === 'denied') vi.spyOn(h.env.store, 'verifyChesly').mockResolvedValueOnce(false)
      if (kind === 'exit') {
        window.dispatchEvent(new Event('pagehide'))
        await settle()
      }
      button.click()
      button.click()
      await settle()
      if (kind === 'denied' || kind === 'exit') expect(writeText).not.toHaveBeenCalled()
      else {
        await vi.waitFor(() =>
          expect(top().textContent).toContain(kind === 'failure' ? 'コピーできません' : 'まだ送信していません'),
        )
        expect(writeText).toHaveBeenCalledExactlyOnceWith(kind === 'voice' ? '声で入力' : '下書きです')
      }
      expect(mock).toHaveBeenCalledTimes(9)
    } finally {
      if (prior) Object.defineProperty(navigator, 'clipboard', prior)
      else Reflect.deleteProperty(navigator, 'clipboard')
    }
  },
)
it('distinguishes peers named self and shows the date in a manual draft', async () => {
  const { mock } = await open()
  const get = mock.getMockImplementation()!
  const sent_at = '2026-01-01T08:30:00Z'
  mock.mockImplementation(async (url, init) =>
    url.includes('messages?')
      ? Response.json({
          messages: [{ ...message, sent_at, sender: { is_me: false, name: '自分' } }],
          next_cursor: null,
        })
      : get(url, init),
  )
  await click($('ion-item[button]'))
  await vi.waitFor(() => expect(top().textContent).toContain('下書きのみ'))
  await click(replyButton('下書きのみ'))
  expect(top().textContent).toContain('相手（自分）')
  expect(top().textContent).toContain(new Date(sent_at).toLocaleString('ja-JP'))
})

it.each(['allowed', 'revoked', 'hidden', 'rejected'])(
  'starts clipboard write during tap, gates draft data: %s',
  async (kind) => {
    const { h } = await open()
    await click($('ion-item[button]'))
    await vi.waitFor(() => expect(top().textContent).toContain('下書きのみ'))
    await click(replyButton('下書きのみ'))
    await input($('ion-textarea[label="返信の下書き"]'), '確認済み')
    await click(replyButton('コピー内容を確認'))
    let release!: (ok: boolean) => void
    const check = new Promise<boolean>((resolve) => {
      release = resolve
    })
    vi.spyOn(h.env.store, 'verifyChesly').mockReturnValueOnce(check)
    class Item {
      constructor(readonly data: Record<string, Promise<Blob>>) {}
    }
    vi.stubGlobal('ClipboardItem', Item)
    let tapping = true
    const received = vi.fn()
    const write = vi.fn(async ([item]: Item[]) => {
      if (!tapping || kind === 'rejected') throw Error('NotAllowedError')
      const blob = await item!.data['text/plain']!
      received(await blob.text())
    })
    const prior = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } })
    try {
      const button = replyButton('下書きだけをコピー')
      button.click()
      button.click()
      tapping = false
      await settle()
      expect(write).toHaveBeenCalledOnce()
      expect(received).not.toHaveBeenCalled()
      if (kind === 'hidden') window.dispatchEvent(new Event('pagehide'))
      release(kind === 'allowed' || kind === 'hidden')
      await settle()
      if (kind === 'allowed') await vi.waitFor(() => expect(received).toHaveBeenCalledExactlyOnceWith('確認済み'))
      else expect(received).not.toHaveBeenCalled()
      if (kind === 'revoked') expect(top().textContent).toContain('許可を確認できません')
      if (kind === 'rejected') expect(top().textContent).toContain('コピーできません')
    } finally {
      release(false)
      if (prior) Object.defineProperty(navigator, 'clipboard', prior)
      else Reflect.deleteProperty(navigator, 'clipboard')
    }
  },
)

it.each(['ok', 'missing', 'changed', 'early', 'email', 'invalid', 'read', 'failed', 'renamed'])(
  'checks all-member group approval %s',
  async (kind) => {
    const target = {
      ...chat,
      type: 'group',
      network: kind === 'email' ? 'email' : 'line',
      member_count: kind === 'invalid' ? 1 : 4,
    }
    const { mock } = await open(false, undefined, [target], null, kind !== 'read')
    const get = mock.getMockImplementation()!
    let reads = 0
    mock.mockImplementation(async (url, init) => {
      if (url.endsWith('/chat_1')) {
        reads++
        if (reads === 2 && kind === 'early') return Response.json({ ...target, member_count: 5 })
        if (reads === 3) {
          if (kind === 'missing') return Response.json({ ...target, member_count: null })
          if (kind === 'changed') return Response.json({ ...target, member_count: 3 })
          if (kind === 'failed') throw Error()
          if (kind === 'renamed') return Response.json({ ...target, name: 'another' })
        }
        return Response.json(target)
      }
      if (kind === 'read' && url.includes('/messages?'))
        return Response.json({ messages: [{ ...message, truncated: false }], next_cursor: null })
      return get(url, init)
    })
    await click($('ion-item[button]'))
    await vi.waitFor(() => expect(top().textContent).toContain('下書きのみ'))
    if (['email', 'invalid', 'read'].includes(kind)) {
      expect(top().textContent).not.toContain('全員に返信')
      expect(top().textContent).not.toContain('返信を書く')
      return
    }
    await click(replyButton('全員に返信'))
    await input($('ion-textarea[label="返信の下書き"]'), '了解')
    await click(replyButton(previewReply))
    for (const label of ['表示人数 4人', '入れ替わり', 'chat_1', '連絡', '了解'])
      expect(top().textContent).toContain(label)
    const sendGroup = 'はい、グループ全員に送信'
    const mark = async (index: number) =>
      ion(top().querySelectorAll<HTMLElement>('ion-checkbox')[index]!, 'ionChange', { checked: true })
    expect(top().querySelectorAll('ion-checkbox.reply-approval')).toHaveLength(2)
    await mark(0)
    await click(replyButton(sendGroup))
    expect(mock).toHaveBeenCalledTimes(9)
    await mark(1)
    await click(replyButton('下書きに戻る'))
    await click(replyButton(previewReply))
    await mark(1)
    await click(replyButton(sendGroup))
    expect(mock).toHaveBeenCalledTimes(9)
    await mark(0)
    const button = replyButton(sendGroup)
    button.click()
    button.click()
    await vi.waitFor(() =>
      expect(top().textContent).toContain(kind === 'ok' ? '返信を受け付けました' : '送信していません'),
    )
    expect(reads).toBe(kind === 'early' ? 2 : 3)
    const posts = mock.mock.calls.filter(([, init]) => init?.method === 'POST')
    expect(posts).toHaveLength(kind === 'ok' ? 1 : 0)
    if (kind === 'ok') {
      expect(mock.mock.calls.at(-2)![0]).toMatch(/chats\/chat_1$/)
      expect(posts[0]![1]!.body).toBe(JSON.stringify({ text: '了解', reply_to: 'msg_1' }))
    }
  },
)
