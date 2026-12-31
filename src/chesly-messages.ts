import { z } from 'zod'
import { queryInbox } from './chesly-inboxes'

const chatId = z
  .string()
  .max(160)
  .regex(/^chat_[a-zA-Z0-9_-]+$/)
const label = z
  .string()
  .trim()
  .max(512)
  .refine((s) => !/[\p{Cc}\p{Cf}]/u.test(s.replaceAll('\u200D', '')))
const timestamp = z.iso.datetime({ offset: true }).nullable()
const chat = z.object({
  id: chatId,
  account_id: queryInbox.shape.id,
  network: queryInbox.shape.network,
  name: label.nullable(),
  type: z.enum(['dm', 'group']),
  member_count: z.int().min(2).optional().catch(undefined),
  is_archived: z.boolean(),
  is_message_request: z.boolean(),
  last_message_at: timestamp,
})
const message = z.object({
  id: z
    .string()
    .max(160)
    .regex(/^msg_[a-zA-Z0-9_-]+$/),
  chat_id: chatId,
  sender: z.object({ name: label, is_me: z.boolean() }),
  text: z.string(),
  truncated: z.boolean(),
  sent_at: timestamp,
  edited: z.boolean(),
  deleted: z.boolean(),
  email: z.object({ subject: label.nullable() }).optional(),
})
const cursor = z.string().min(1).max(2048).nullable()
const alteredLabels = new WeakSet<Chat>()
const listedChat = chat.extend({ name: z.string().nullable() }).transform(({ name, ...rest }, ctx) => {
  const parsed = label.nullable().safeParse(name)
  if (!parsed.success) {
    ctx.addIssue({ code: 'custom', message: 'label' })
    return z.NEVER
  }
  const row = { ...rest, name: parsed.data }
  if (name && /[\p{Cc}\p{Cf}]/u.test(name)) alteredLabels.add(row)
  return row
})
export function intactLabel(row: Chat) {
  return !alteredLabels.has(row)
}
const chats = z.object({ chats: z.array(listedChat).max(50), next_cursor: cursor })
const messages = z.object({ messages: z.array(message).max(25), next_cursor: cursor })
export type Inbox = z.infer<typeof queryInbox>
export type Chat = z.infer<typeof chat>
type Unsafe = (text: string) => boolean
const belongs = (row: Chat, inbox: Inbox) => row.account_id === inbox.id && row.network === inbox.network
const eligible = (row: Chat) => !row.is_archived && !row.is_message_request
export function chatPage(input: unknown, inbox: Inbox, unsafe: Unsafe) {
  const page = chats.parse(input)
  const ids = new Set<string>()
  const rows = page.chats.filter((c) => {
    if (!belongs(c, inbox) || ids.has(c.id) || unsafe(c.name ?? '') || unsafe(c.id)) throw new Error('changed')
    ids.add(c.id)
    return eligible(c)
  })
  return { rows, more: !!page.next_cursor, next: page.next_cursor, excluded: rows.length !== page.chats.length }
}
export function sameChat(input: unknown, inbox: Inbox, selected: Chat) {
  const c = chat.parse(input)
  return (
    eligible(c) && belongs(c, inbox) && c.id === selected.id && c.type === selected.type && c.name === selected.name
  )
}
export async function messagePage(input: unknown, selected: Chat, unsafe: Unsafe) {
  const page = messages.parse(input)
  const ids = new Set<string>()
  const pending = page.messages.flatMap((m) => {
    if (m.chat_id !== selected.id || ids.has(m.id)) throw new Error('changed')
    ids.add(m.id)
    if (m.deleted || !m.text.trim()) return []
    const subject = m.email?.subject ?? ''
    if (unsafe(m.text) || unsafe(m.sender.name) || unsafe(subject) || unsafe(m.id)) throw new Error('unsafe')
    const text = m.text.replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === '\n' || c === '\u200D' ? c : ' ')).trim()
    if (!text) return []
    const excerpt = Array.from(text).slice(0, 2000).join('').trimEnd()
    return [
      {
        digest: () => crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([m.text, m.truncated]))),
        id: m.id,
        sender: m.sender,
        subject,
        ...(m.email && { isEmail: true }),
        text: excerpt,
        at: m.sent_at,
        edited: m.edited,
        truncated: m.truncated || excerpt !== text,
      },
    ]
  })
  const rows = await Promise.all(
    pending.map(async ({ digest, ...row }) => ({
      ...row,
      fingerprint: btoa(String.fromCharCode(...new Uint8Array(await digest()))),
    })),
  )
  return { rows, more: !!page.next_cursor, excluded: rows.length !== page.messages.length }
}
export function checkedChat(input: unknown, inbox: Inbox, unsafe: Unsafe) {
  const c = chat.parse(input)
  if (!eligible(c) || !belongs(c, inbox) || unsafe(c.id) || unsafe(c.name ?? '')) throw new Error('changed')
  return c
}

export function spokenFilter(text: string) {
  return (
    text
      .normalize('NFKC')
      .trim()
      .replace(/[。.!?]+$/u, '')
      .trim() || text
  )
}
export function filterChats(rows: Chat[], query: string) {
  const key = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s/gu, '')
  const needle = key(query)
  return rows.filter((c) => !needle || key(c.name ?? '').includes(needle) || key(c.id).includes(needle))
}
