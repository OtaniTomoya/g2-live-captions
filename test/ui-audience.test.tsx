// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { invitation, present } from '../src/audience'
import { credentialFor, parseSettings, redact, withoutKeys } from '../src/config'
import {
  AUDIENCE_WORKERS,
  audienceOrigin,
  CALENDAR_WORKERS,
  calendarOrigin,
  REMINDER_WORKERS,
  reminderOrigin,
} from '../src/providers'
import { $, click, configured, harness, input, settle, top } from './helpers/ui'

const workers = AUDIENCE_WORKERS as Set<string>
const origin = 'https://questions.invalid'
const apiKey = 'g2qa_' + 'x'.repeat(43)
const room = { code: 'ABCDEF', session: 'e'.repeat(32) }
const connection = { origin, apiKey, room }
const question = { id: 'a'.repeat(32), votes: 2, text: '次回の開催は？', name: '参加者', voted: false }
const send = vi.fn<typeof fetch>()
const ctl = (s: string) => $('[data-testid="qa-' + s + '"]')
const tap = (s: string) => click(ctl(s))
const list = () => Response.json({ questions: [question] })
beforeEach(() => {
  workers.add(origin)
  vi.stubGlobal('origin', 'https://phone.invalid')
  vi.stubGlobal('fetch', send.mockReset())
})
afterEach(() => {
  workers.clear()
  for (const set of [CALENDAR_WORKERS, REMINDER_WORKERS]) (set as Set<string>).delete(origin)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
async function page(saved = false) {
  const h = await harness(configured({ audience: saved ? connection : null }))
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-presentation"]'))
  await vi.waitFor(() => expect(top().textContent).toContain('質問受付'))
  await click($('[data-testid="audience-open"]'))
  await vi.waitFor(() => expect(top().textContent).toContain('参加コードを知る人'))
  return h
}
it('keeps the presenter key and session scoped to a dedicated build origin', async () => {
  const s = configured({ audience: connection })
  expect(audienceOrigin()).toBe(origin)
  expect(withoutKeys(s).audience).toBeNull()
  expect(redact(apiKey, s)).toBe('***')
  expect(credentialFor({ apiKey, baseUrl: 'https://api.openai.com', keyOrigin: 'https://api.openai.com' })).toBeNull()
  expect(parseSettings(JSON.stringify({ ...s, audience: { ...connection, apiKey: 'bad' } })).audience).toBeNull()
  expect(invitation(origin, room)).toMatch(/^data:image\/gif;base64,/)
  for (const set of [CALENDAR_WORKERS, REMINDER_WORKERS]) {
    const other = set as Set<string>
    other.add(origin)
    expect(audienceOrigin()).toBeUndefined()
    expect(calendarOrigin()).toBeUndefined()
    expect(reminderOrigin()).toBeUndefined()
    other.delete(origin)
  }
  workers.clear()
  workers.add('https://new.invalid')
  await expect(present(connection, { action: 'list', room }, new AbortController().signal, () => s)).rejects.toThrow()
  expect(send).not.toHaveBeenCalled()
})
it('requires confirmation and sends only to the owner endpoint, answering by ID', async () => {
  const h = await page()
  await input(ctl('key'), apiKey)
  await tap('save')
  await vi.waitFor(() => expect(top().textContent).toContain('受付を開始'))
  h.overlays.confirmAnswers.push(false)
  await tap('start')
  expect(send).not.toHaveBeenCalled()
  send.mockResolvedValueOnce(Response.json(room))
  await tap('start')
  await vi.waitFor(() => expect(h.store.get().settings.audience?.room).toEqual(room))
  expect(top().textContent).toContain(room.code)
  expect(top().textContent).not.toContain(apiKey)
  expect(top().querySelector('img')?.getAttribute('src')).toMatch(/^data:image/)
  send.mockResolvedValueOnce(list())
  await tap('list')
  await vi.waitFor(() => expect(top().textContent).toContain(question.text))
  send.mockResolvedValueOnce(Response.json({ id: question.id }))
  await tap('answer')
  await vi.waitFor(() => expect(top().textContent).not.toContain(question.text))
  send.mockRejectedValueOnce(new Error(apiKey))
  await tap('close')
  expect(top().textContent).not.toContain(apiKey)
  expect(h.store.get().settings.audience?.room).toEqual(room)
  send.mockResolvedValueOnce(Response.json({ closed: true }))
  await tap('close')
  await vi.waitFor(() => expect(h.store.get().settings.audience?.room).toBeNull())
  const requests = send.mock.calls.map(([url, opts]) => {
    expect(url).toBe(origin + '/present')
    expect(opts).toMatchObject({
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      headers: { Authorization: 'Bearer ' + apiKey },
    })
    return Object.fromEntries(opts!.body as URLSearchParams)
  })
  expect(requests).toEqual([
    { action: 'start' },
    { action: 'list', ...room },
    { action: 'answer', ...room, id: question.id },
    { action: 'close', ...room },
    { action: 'close', ...room },
  ])
})
it('does not reconnect automatically and ignores a response after switching tabs', async () => {
  const h = await page(true)
  expect(send).not.toHaveBeenCalled()
  let resolve!: (r: Response) => void
  send.mockReturnValueOnce(
    new Promise((r) => {
      resolve = r
    }),
  )
  await tap('list')
  const signal = send.mock.calls[0]![1]!.signal
  h.env.nav.selectTab('today')
  expect(signal?.aborted).toBe(true)
  resolve(list())
  h.env.nav.selectTab('settings')
  await settle()
  expect(top().textContent).not.toContain(question.text)
  expect(top().textContent).toContain('受付に再接続')
})
it('keeps a way to close after start succeeds but local storage fails', async () => {
  const h = await page()
  await input(ctl('key'), apiKey)
  await tap('save')
  await vi.waitFor(() => expect(top().textContent).toContain('受付を開始'))
  vi.spyOn(h.kv, 'set').mockResolvedValue(false)
  send.mockResolvedValueOnce(Response.json(room))
  await tap('start')
  await vi.waitFor(() => expect(top().textContent).toContain('会場情報を保存できませんでした'))
  send.mockResolvedValueOnce(Response.json({ closed: true }))
  await tap('close')
  await vi.waitFor(() => expect(top().textContent).toContain('受付を終了しました'))
  expect(top().textContent).toContain('再起動後に会場が残っていたら')
})
it('warns about active rooms on global erasure', async () => {
  const h = await harness(configured({ audience: connection }))
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-data"]'))
  h.overlays.confirmAnswers.push(false)
  await click($('[data-testid="delete-all"]'))
  await vi.waitFor(() => expect(h.overlays.confirmMessages.at(-1)).toContain('質問受付'))
  expect(h.overlays.confirmMessages.at(-1)).toContain('12時間')
})
it('warns after switching tabs during start', async () => {
  const h = await page()
  await input(ctl('key'), apiKey)
  await tap('save')
  send.mockReturnValueOnce(new Promise(() => {}))
  await tap('start')
  expect(send).toHaveBeenCalledTimes(1)
  h.env.nav.selectTab('today')
  h.env.nav.selectTab('settings')
  await settle()
  expect(top().textContent).toContain('開始中に画面を離れた')
  expect(top().textContent).toContain('12時間')
})
it('clears transient automatic errors on recovery and distinguishes closure', async () => {
  await page(true)
  send.mockResolvedValueOnce(list())
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  try {
    await tap('list')
    await vi.waitFor(() => expect(top().textContent).toContain(question.text))
    send.mockRejectedValueOnce(new Error())
    await vi.advanceTimersByTimeAsync(10000)
    await vi.waitFor(() => expect(top().textContent).toContain('一覧を更新できません'))
    send.mockResolvedValueOnce(list())
    await vi.advanceTimersByTimeAsync(10000)
    await vi.waitFor(() => expect(top().textContent).not.toContain('一覧を更新できません'))
    send.mockResolvedValueOnce(new Response(null, { status: 410 }))
    await vi.advanceTimersByTimeAsync(10000)
    await vi.waitFor(() => expect(top().textContent).toContain('受付は終了しています'))
    expect(top().textContent).not.toContain(question.text)
  } finally {
    vi.useRealTimers()
  }
})
it.each(['list', 'close'])('can forget a purged room after a denied %s without assuming closure', async (action) => {
  const h = await page(true)
  send.mockResolvedValueOnce(new Response(null, { status: 403 }))
  await tap(action)
  await vi.waitFor(() => expect(top().textContent).toContain('会場の期限'))
  expect(h.store.get().settings.audience).toEqual(connection)
  h.overlays.confirmAnswers.push(false)
  await tap('forget')
  expect(h.overlays.confirmMessages.at(-1)).toContain('最長12時間')
  expect(h.store.get().settings.audience).toEqual(connection)
  vi.spyOn(h.kv, 'set').mockResolvedValueOnce(false)
  await tap('forget')
  await vi.waitFor(() => expect(top().textContent).toContain('設定を保存できませんでした'))
  expect(h.store.get().settings.audience).toEqual(connection)
  await tap('forget')
  await vi.waitFor(() => expect(top().textContent).toContain('受付を開始'))
  expect(top().textContent).not.toContain('受付を終了しました')
  expect(h.store.get().settings.audience).toEqual({ ...connection, room: null })
  expect(send).toHaveBeenCalledTimes(1)
})
it('never restores a forgotten room from a late reconnect', async () => {
  const h = await page(true)
  let resolve!: (r: Response) => void
  send.mockReturnValueOnce(
    new Promise((r) => {
      resolve = r
    }),
  )
  await tap('list')
  await tap('forget')
  expect(h.overlays.confirmMessages).toHaveLength(0)
  expect(h.store.get().settings.audience).toEqual(connection)
  h.env.nav.selectTab('today')
  h.env.nav.selectTab('settings')
  await settle()
  await tap('forget')
  await vi.waitFor(() => expect(top().textContent).toContain('受付を開始'))
  resolve(list())
  await settle()
  expect(top().textContent).not.toContain(question.text)
  const next = { code: 'ZBCDEF', session: 'b'.repeat(32) }
  send.mockResolvedValueOnce(Response.json(next))
  await tap('start')
  await vi.waitFor(() => expect(h.store.get().settings.audience).toEqual({ ...connection, room: next }))
})
it.each([404, 410, 503])('allows local recovery after reconnect returns %i', async (status) => {
  const h = await page(true)
  send.mockResolvedValueOnce(new Response(null, { status }))
  await tap('list')
  await tap('forget')
  await vi.waitFor(() => expect(h.store.get().settings.audience).toEqual({ ...connection, room: null }))
  expect(send).toHaveBeenCalledTimes(1)
})

it('§113 shares one presenter job, keeps failed answers retryable and ignores detached gestures', async () => {
  const h = await page(true)
  let gesture!: import('../src/lifecycle/audience-reader').AudienceAction
  const update = vi.fn()
  const open = vi.fn((_initial: unknown, sendAction: typeof gesture, exit: () => void) => {
    gesture = sendAction
    return { update, close: exit }
  })
  Object.assign(h.controller, { openAudience: open })
  send.mockResolvedValueOnce(list())
  await tap('list')
  h.overlays.confirmAnswers.push(false)
  await tap('lens')
  expect(open).not.toHaveBeenCalled()
  await tap('lens')
  expect(open).toHaveBeenCalledOnce()
  expect(h.overlays.confirmMessages.at(-1)).toContain('5秒')
  let resolve!: (r: Response) => void
  send.mockReturnValueOnce(
    new Promise((r) => {
      resolve = r
    }),
  )
  gesture('answer', question.id)
  await tap('answer')
  expect(send).toHaveBeenCalledTimes(2)
  expect(update).toHaveBeenLastCalledWith({ state: 'busy', questions: [question] })
  resolve(new Response(null, { status: 503 }))
  await vi.waitFor(() => expect(update).toHaveBeenLastCalledWith({ state: 'failed', questions: [question] }))
  send.mockResolvedValueOnce(Response.json({ id: question.id }))
  gesture('answer', question.id)
  await vi.waitFor(() => expect(update).toHaveBeenLastCalledWith({ state: 'ready', questions: [] }))
  send.mockResolvedValueOnce(Response.json({ closed: true }))
  gesture('close', '')
  await vi.waitFor(() => expect(h.store.get().settings.audience?.room).toBeNull())
  expect(update).toHaveBeenLastCalledWith({ state: 'closed', questions: [] })
  h.env.nav.selectTab('today')
  gesture('close', '')
  expect(send).toHaveBeenCalledTimes(4)
})

it('§113 blocks a lens gesture when the last queue is 25 seconds old even before timers run', async () => {
  const h = await page(true)
  let gesture!: import('../src/lifecycle/audience-reader').AudienceAction
  const update = vi.fn()
  Object.assign(h.controller, {
    openAudience: (_: unknown, action: typeof gesture, close: () => void) => {
      gesture = action
      return { update, close }
    },
  })
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000)
  send.mockResolvedValueOnce(list())
  await tap('list')
  await tap('lens')
  clock.mockReturnValue(26000)
  gesture('answer', question.id)
  await settle()
  expect(send).toHaveBeenCalledTimes(1)
  expect(update).toHaveBeenLastCalledWith({ questions: [question], state: 'stale' })
  send.mockResolvedValueOnce(list())
  await tap('list')
  expect(update).toHaveBeenLastCalledWith({ questions: [question], state: 'ready' })
})
it('§113 freezes the lens during polling and keeps stale controls locked after a failed phone close', async () => {
  const h = await page(true)
  const update = vi.fn()
  Object.assign(h.controller, { openAudience: () => ({ update, close: vi.fn() }) })
  send.mockResolvedValueOnce(list())
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  try {
    await tap('list')
    await tap('lens')
    let resolve!: (r: Response) => void
    send.mockReturnValueOnce(
      new Promise((r) => {
        resolve = r
      }),
    )
    await vi.advanceTimersByTimeAsync(10000)
    await settle()
    expect(update).toHaveBeenLastCalledWith({ questions: [question], state: 'busy' })
    resolve(new Response(null, { status: 503 }))
    await settle()
    send.mockRejectedValueOnce(new Error())
    await tap('close')
    expect(update).toHaveBeenLastCalledWith({ questions: [question], state: 'stale' })
    await tap('answer')
    expect(send).toHaveBeenCalledTimes(3)
    send.mockReturnValueOnce(
      new Promise((r) => {
        resolve = r
      }),
    )
    await vi.advanceTimersByTimeAsync(10000)
    await settle()
    expect(update).toHaveBeenLastCalledWith({ questions: [question], state: 'stale' })
    resolve(list())
    await settle()
    expect(update).toHaveBeenLastCalledWith({ questions: [question], state: 'ready' })
  } finally {
    vi.useRealTimers()
  }
})
