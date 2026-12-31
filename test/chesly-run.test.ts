// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { readDaily, setDaily } from '../src/chesly-daily'
import { dailyTarget, runDaily } from '../src/chesly-run'
import { AppDB } from '../src/db'
import type { ChatReply, ChatRequest } from '../src/phone-chat'
import { configured } from './helpers/ui'

const revision = crypto.randomUUID()
const owner = { user: 'usr_test', key: 'key_demo', scope: 'read' as const }
const settings = configured({ chesly: { revision, owner, apiKey: 'ck_live_' + 'z'.repeat(32) } })
const inbox = { id: 'acct_demo', network: 'email' }
const at = new Date(2026, 11, 25, 12).getTime()
const sent = new Date(at - 5000).toISOString()
const chat = {
  id: 'chat_1',
  account_id: inbox.id,
  network: inbox.network,
  name: '秘密の連絡',
  type: 'dm',
  is_archived: false,
  is_message_request: false,
  last_message_at: sent,
}
const message = {
  id: 'msg_1',
  chat_id: chat.id,
  sender: { name: '送信者', is_me: false },
  text: '提出してください',
  sent_at: sent,
  truncated: false,
  deleted: false,
  edited: false,
}
let db: AppDB
beforeEach(async () => {
  db = new AppDB(crypto.randomUUID())
  await db.open()
  vi.spyOn(Date, 'now').mockReturnValue(at)
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await db.delete()
})
async function fixture() {
  const grant = { revision, target: (await dailyTarget(settings))!, accounts: [inbox] }
  const { generation } = await setDaily(db, undefined, grant, () => true)
  const chats = [{ ...chat }]
  const messages = [{ ...message }]
  const fetch = vi.fn(async (url: string) => {
    const path = new URL(url).pathname
    if (path === '/v1/me')
      return Response.json({ user: { id: owner.user }, key: { id: owner.key, scope: owner.scope } })
    if (path === '/v1/accounts')
      return Response.json({ accounts: [{ ...inbox, status: 'connected', display_name: '私用' }] })
    if (path === '/v1/chats') return Response.json({ chats, next_cursor: null })
    const c = chats.find((i) => path.split('/')[3] === i.id)
    if (!c) throw Error()
    if (path.endsWith('/messages'))
      return Response.json({
        messages: messages.map((m) => ({ ...m, chat_id: c.id, id: m.id + c.id })),
        next_cursor: null,
      })
    return Response.json(c)
  })
  vi.stubGlobal('fetch', fetch)
  const signal = new AbortController()
  const ask = vi.fn(
    async (_req: ChatRequest): Promise<ChatReply> => ({
      turn: { question: '候補', answer: { text: '1件' } },
      suggestions: [{ kind: 'request', source: 1, title: '提出', quote: message.text, due: null }],
    }),
  )
  const job = { db, generation, settings, signal: signal.signal, current: () => true, verify: async () => true, ask }
  return { job, ask, signal, chats, messages, fetch }
}
it('runs once, sends only projected text and rechecks before local commit', async () => {
  const { job, ask, fetch } = await fixture()
  expect(await runDaily(job)).toMatchObject({ added: 1, outcome: 'completed' })
  expect(await runDaily(job)).toBeUndefined()
  expect(ask).toHaveBeenCalledTimes(1)
  expect(ask.mock.calls[0]?.[0].inbox?.excerpts).toEqual([
    { text: message.text, self: false, truncated: false, edited: false },
  ])
  expect(fetch.mock.calls.filter(([url]) => url.includes('/messages?'))).toHaveLength(2)
  expect(await db.tasks.count()).toBe(1)
  expect(JSON.stringify(await db.tasks.toArray())).not.toContain(message.text)
})
it.each(['private', 'target', 'revision', 'background', 'storage', 'generation'])(
  'makes no calls for %s',
  async (kind) => {
    const { job, fetch, ask } = await fixture()
    if (kind === 'private') job.settings = { ...settings, privateMode: true }
    if (kind === 'target')
      job.settings = { ...settings, llmProviders: settings.llmProviders.map((r) => ({ ...r, model: 'other' })) }
    if (kind === 'revision')
      job.settings = { ...settings, chesly: { ...settings.chesly!, revision: crypto.randomUUID() } }
    if (kind === 'background') job.current = () => false
    if (kind === 'storage') job.verify = async () => false
    if (kind === 'generation') job.generation = crypto.randomUUID()
    expect(await runDaily(job)).toBeUndefined()
    expect(fetch).not.toHaveBeenCalled()
    expect(ask).not.toHaveBeenCalled()
    expect((await readDaily(db))?.last).toBeNull()
  },
)
it.each(['edited', 'new', 'revoked', 'cancel', 'badQuote', 'error'])('does not commit after %s', async (kind) => {
  const { job, messages, signal, ask } = await fixture()
  const original = ask.getMockImplementation()!
  ask.mockImplementation(async (request) => {
    if (kind === 'edited') messages[0]!.edited = true
    if (kind === 'new') messages.unshift({ ...message, id: 'msg_new', text: 'もう不要です' })
    if (kind === 'revoked') await setDaily(db, job.generation, null, () => true)
    if (kind === 'cancel') signal.abort()
    if (kind === 'error') return { message: '失敗' }
    const result = await original(request)
    if (kind === 'badQuote' && 'turn' in result) result.suggestions![0]!.quote = '他人'
    return result
  })
  if (['cancel', 'revoked'].includes(kind)) await expect(runDaily(job)).rejects.toThrow()
  else expect(await runDaily(job)).toMatchObject({ outcome: 'skipped' })
  expect(ask).toHaveBeenCalledOnce()
  expect(await db.tasks.count()).toBe(0)
})
it.each(['group', 'truncated', 'future', 'old', 'unknown'])('ignores %s', async (kind) => {
  const { job, messages, chats, ask } = await fixture()
  if (kind === 'group') chats[0]!.type = 'group'
  if (kind === 'truncated') messages[0]!.truncated = true
  if (kind === 'unknown') Object.assign(messages[0]!, { sent_at: null })
  if (kind === 'old' || kind === 'future')
    chats[0]!.last_message_at = new Date(at + (kind === 'old' ? -86400000 : 1)).toISOString()
  await runDaily(job)
  expect(ask).not.toHaveBeenCalled()
  expect(await db.tasks.count()).toBe(0)
})
it('bounds calls across threads, deduplicates titles and reports partial coverage', async () => {
  const { job, chats, ask } = await fixture()
  for (let i = 2; i <= 6; i++) chats.push({ ...chat, id: 'chat_' + i })
  expect(await runDaily(job)).toMatchObject({ outcome: 'partial', added: 1 })
  expect(ask).toHaveBeenCalledTimes(5)
})
it('never crosses missing context to act on an older request', async () => {
  const { job, messages, ask } = await fixture()
  messages[0]!.sent_at = new Date(at - 7000).toISOString()
  messages.unshift(
    { ...message, id: 'msg_latest', text: '了解' },
    { ...message, id: 'msg_gap', text: '', truncated: true, sent_at: new Date(at - 6000).toISOString() },
  )
  expect(await runDaily(job)).toMatchObject({ outcome: 'partial', added: 0 })
  expect(ask).not.toHaveBeenCalled()
})
it('excludes a message a fraction of a millisecond past the cutoff', async () => {
  const { job, messages, chats, ask } = await fixture()
  messages[0]!.sent_at = chats[0]!.last_message_at = new Date(at).toISOString().replace('000Z', '000500Z')
  expect(await runDaily(job)).toMatchObject({ outcome: 'partial', added: 0 })
  expect(ask).not.toHaveBeenCalled()
})
it('keeps submillisecond messages above the open lower boundary', async () => {
  const { job, messages, chats } = await fixture()
  messages[0]!.sent_at = chats[0]!.last_message_at = new Date(at - 86400000).toISOString().replace('000Z', '000001Z')
  expect(await runDaily(job)).toMatchObject({ outcome: 'completed', added: 1 })
})
it('rejects a stale page when distinct instants round up to the same millisecond', async () => {
  const { job, messages, chats, ask } = await fixture()
  messages[0]!.sent_at = sent.replace('000Z', '000500Z')
  chats[0]!.last_message_at = sent.replace('000Z', '001000Z')
  expect(await runDaily(job)).toMatchObject({ outcome: 'partial', added: 0 })
  expect(ask).not.toHaveBeenCalled()
})
it('orders the full fractional seconds and accepts equivalent precision', async () => {
  const { job, messages, chats, ask } = await fixture()
  messages[0]!.sent_at = sent.replace('000Z', '000010Z')
  messages.push({ ...message, id: 'msg_latest', text: 'もう不要です', sent_at: sent.replace('000Z', '000011Z') })
  chats[0]!.last_message_at = sent.replace('000Z', '000011000Z')
  ask.mockResolvedValue({ turn: { question: '候補', answer: { text: '0件' } }, suggestions: [] })
  expect(await runDaily(job)).toMatchObject({ outcome: 'completed', added: 0 })
  expect(ask.mock.calls[0]?.[0].inbox?.excerpts[0]?.text).toBe('もう不要です')
})
