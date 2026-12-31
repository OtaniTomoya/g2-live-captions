import { listCheslyChats, listCheslyMessages } from './chesly'
import { type InboxMessage, projectMessages } from './chesly-ask'
import { currentDaily, finishDaily, readDaily, reserveDaily } from './chesly-daily'
import type { Chat, Inbox } from './chesly-messages'
import { proposals, taskQuestion } from './chesly-suggestions'
import { llmForUse, originOf, type Settings, unsafeModelLabel, validateLlmRecord } from './config'
import type { AppDB } from './db'
import { deliverDigest } from './digest-client'
import { currentDigest, finishDigest, readDigest, reserveDigest } from './digest-ledger'
import { digestTitle } from './digest-wire'
import { abortable } from './llm/client'
import type { ChatReply, ChatRequest } from './phone-chat'
import { digestOrigin } from './providers'

export async function dailyTarget(settings: Settings) {
  const p = llmForUse(settings, 'actions')
  if (
    !p ||
    settings.privateMode ||
    !settings.chesly ||
    settings.askAgentId ||
    !settings.display.showSupport ||
    validateLlmRecord(p).length ||
    unsafeModelLabel(originOf(p.endpoint.baseUrl) + '　' + p.model, settings)
  )
    return
  const bytes = new TextEncoder().encode(
    JSON.stringify([p.id, p.endpoint.baseUrl, p.apiStyle, p.structuredOutput, p.reasoningEffort, p.model]),
  )
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (n) =>
    n.toString(16).padStart(2, '0'),
  ).join('')
}
type Job = {
  db: AppDB
  settings: Settings
  generation: string
  signal: AbortSignal
  current: () => boolean
  verify: () => Promise<boolean>
  ask: (request: ChatRequest, signal: AbortSignal) => Promise<ChatReply>
}
function instant(s: string | null) {
  const tail = /\.[0-9]{3}([0-9]+)/u.exec(s ?? '')?.[1] ?? ''
  const ms = s ? Date.parse(s.replace(/(\.[0-9]{3})[0-9]+/u, '$1')) : NaN
  return { ms, tail }
}
function compare(a: string | null, b: string | null) {
  const x = instant(a),
    y = instant(b)
  const n = Math.max(x.tail.length, y.tail.length)
  const left = x.tail.padEnd(n, '0'),
    right = y.tail.padEnd(n, '0')
  return x.ms - y.ms || (left < right ? -1 : left > right ? 1 : 0)
}
function stamp(s: string | null) {
  // Round up only for the open lower and closed upper millisecond boundaries.
  const { ms, tail } = instant(s)
  return ms + Number(/[1-9]/u.test(tail))
}
function requireValid(ok: unknown): asserts ok {
  if (!ok) throw Error('daily unavailable')
}
export async function runDaily({ db, settings, generation, signal: lifetime, current: idle, verify: saved, ask }: Job) {
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(270000)])
  const current = () => !signal.aborted && idle()
  const row = await readDaily(db)
  if (
    !row?.grant ||
    row.generation !== generation ||
    row.grant.revision !== settings.chesly?.revision ||
    row.grant.target !== (await dailyTarget(settings)) ||
    !current() ||
    !(await abortable(saved(), signal))
  )
    return
  const run = await reserveDaily(db, generation, current)
  if (!run) return
  const verify = async () =>
    current() && (await abortable(saved(), signal)) && (await currentDaily(db, run)) && current()
  try {
    const { items, partial } = await collect({ settings, current, signal, verify, ask }, row.grant.accounts, run)
    return await finishDaily(db, run, partial ? 'partial' : 'completed', items, current)
  } catch {
    if (!(await verify())) throw Error('daily interrupted')
    return finishDaily(db, run, 'skipped', [], current)
  }
}

async function collect(
  { settings, current, signal, verify, ask }: Omit<Job, 'db' | 'generation'>,
  accounts: Inbox[],
  run: { since: number; cutoff: number },
) {
  const source = (inbox: Inbox) => ({ settings, inbox, mode: null, current, signal, verify })
  const recent = (at: number) => at > run.since && at <= run.cutoff
  const items: { at: number; title: string; due: string | null }[] = []
  const confirm: (() => Promise<void>)[] = []
  let partial = false
  const chats: { chat: Chat; inbox: Inbox }[] = []
  for (const inbox of accounts) {
    const result = await listCheslyChats(source(inbox))
    requireValid('data' in result)
    partial ||= result.data.more
    for (const chat of result.data.rows) {
      if (chat.type !== 'dm') continue
      const at = stamp(chat.last_message_at)
      if (!Number.isFinite(at) || at > run.cutoff) partial = true
      else if (recent(at)) chats.push({ chat, inbox })
    }
  }
  partial ||= chats.length > 5
  for (const { chat, inbox } of chats
    .sort((a, b) => compare(b.chat.last_message_at, a.chat.last_message_at))
    .slice(0, 5)) {
    if (items.length >= 5) {
      partial = true
      break
    }
    const read = async () => {
      const result = await listCheslyMessages(source(inbox), chat)
      requireValid('data' in result)
      return result.data
    }
    const page = await read()
    partial ||= page.more
    if (page.excluded || page.rows.some((m) => !Number.isFinite(stamp(m.at)))) {
      partial = true
      continue
    }
    const ordered = [...page.rows].sort((a, b) => compare(b.at, a.at))
    if (!ordered[0] || compare(ordered[0].at, chat.last_message_at) !== 0) {
      partial = true
      continue
    }
    const selected: InboxMessage[] = []
    let size = 0
    for (const m of ordered) {
      const at = stamp(m.at)
      if (at <= run.since) continue
      size += Array.from(m.text).length
      if (!recent(at) || m.truncated || size > 6000 || selected.length === 10) {
        partial = true
        break
      }
      selected.push(m)
    }
    if (!selected.length) {
      partial = true
      continue
    }
    const excerpts = projectMessages(selected, settings)
    requireValid(excerpts)
    const tasks = inbox.network === 'email' ? 'email' : 'messages'
    requireValid(await verify())
    const reply = await abortable(
      ask({ settings, question: taskQuestion, previous: [], inbox: { excerpts, tasks, verify } }, signal),
      signal,
    )
    requireValid('suggestions' in reply && reply.suggestions)
    const checked = proposals(JSON.stringify({ suggestions: reply.suggestions }), excerpts, tasks, settings)
    requireValid(checked)
    if (checked.length) confirm.push(async () => requireValid(JSON.stringify(await read()) === JSON.stringify(page)))
    for (const task of checked) {
      if (items.length === 5) {
        partial = true
        break
      }
      items.push({ at: stamp(selected[task.source - 1]!.at), title: task.title, due: task.due })
    }
  }
  for (const check of confirm) await check()
  requireValid(await verify())
  return { items, partial }
}

export async function runDigest({
  db,
  settings,
  generation,
  signal: lifetime,
  current: idle,
  verify: saved,
  ask,
}: Job) {
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(270000)])
  const current = () => !signal.aborted && idle()
  const row = await readDigest(db)
  const service = settings.digest
  if (
    !service ||
    service.connection.origin !== digestOrigin() ||
    !row?.grant ||
    row.generation !== generation ||
    row.grant.service !== service.revision ||
    row.grant.zone !== service.connection.zone ||
    row.grant.revision !== settings.chesly?.revision ||
    row.grant.target !== (await dailyTarget(settings)) ||
    !current() ||
    !(await abortable(saved(), signal))
  )
    return
  const run = await reserveDigest(db, row, current)
  if (!run) return
  const verify = async () =>
    current() && (await abortable(saved(), signal)) && (await currentDigest(db, run)) && current()
  const gate = { settings, current, signal, verify }
  let outcome: Awaited<ReturnType<typeof deliverDigest>> = 'skipped'
  try {
    const batch = await collect({ ...gate, ask }, row.grant.accounts, run)
    const items = batch.items
      // Only the verified due field may supply the mail's deadline prefix.
      .filter(
        ({ title }) =>
          !title
            .normalize('NFKC')
            .replace(/[\s\p{Default_Ignorable_Code_Point}]/gu, '')
            .startsWith('期限'),
      )
      .map(({ title, due }) => (due ? `期限 ${due}　${title}` : title))
      .filter((t) => digestTitle.safeParse(t).success)
    outcome = await deliverDigest(gate, service.connection, {
      day: run.day,
      partial: batch.partial || items.length !== batch.items.length,
      items,
    })
  } catch {
    if (!(await verify())) throw Error('digest interrupted')
  }
  await finishDigest(db, run, outcome, current)
  return outcome
}
