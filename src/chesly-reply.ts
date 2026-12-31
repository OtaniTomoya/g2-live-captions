import { z } from 'zod'
import { listCheslyMessages } from './chesly'
import { type InboxMessage, unchangedMessages, unsafeExcerpt } from './chesly-ask'
import { type Chat, intactLabel } from './chesly-messages'
import { containsStoredKey } from './config'
import { abortable } from './llm/client'
import { CHESLY_API } from './providers'
import { limitedBody } from './search'

type Source = Parameters<typeof listCheslyMessages>[0]
type Outcome = 'blocked' | 'unknown' | 'accepted'
const receipt = z.object({
  id: z
    .string()
    .max(160)
    .regex(/^msg_[a-zA-Z0-9_-]+$/),
  chat_id: z.string(),
  reply_to: z.string(),
  text: z.string(),
  sender: z.object({ is_me: z.literal(true) }),
  deleted: z.literal(false),
  truncated: z.literal(false),
  delivery: z.object({ status: z.enum(['queued', 'sent', 'delivered']) }),
})

function visible(value: string | null) {
  return !!value?.replace(/[\p{Default_Ignorable_Code_Point}\u2800]/gu, '').trim()
}

export function replyTarget(source: Source, chat: Chat, original: InboxMessage) {
  return (
    source.settings.chesly?.owner.scope === 'full' &&
    (chat.type === 'dm' ||
      (chat.type === 'group' && Number.isSafeInteger(chat.member_count) && (chat.member_count ?? 0) >= 2)) &&
    visible(chat.name) &&
    intactLabel(chat) &&
    chat.network.toLowerCase() !== 'email' &&
    chat.network === source.inbox.network &&
    chat.account_id === source.inbox.id &&
    !original.isEmail &&
    !original.sender.is_me &&
    !original.truncated &&
    visible(original.sender.name)
  )
}

export function validReplyText(text: string, settings: Source['settings']) {
  return !(
    !text.trim() ||
    text !== text.trim() ||
    text.length > 1000 ||
    /[\p{Cs}\p{Bidi_Control}]/u.test(text) ||
    /[\p{Cc}\p{Cf}]/u.test(text.replace(/[\n\u200D]/gu, '')) ||
    !visible(text) ||
    unsafeExcerpt(text, settings)
  )
}

export function prepareReply(source: Source, chat: Chat, original: InboxMessage, text: string) {
  const { settings, signal } = source
  const linked = settings.chesly
  if (
    !linked ||
    linked.owner.scope !== 'full' ||
    settings.privateMode ||
    signal.aborted ||
    !source.current() ||
    !replyTarget(source, chat, original) ||
    !validReplyText(text, settings)
  )
    return null
  const target = Object.freeze({ ...chat })
  const message = Object.freeze({ ...original, sender: Object.freeze({ ...original.sender }) })
  const token = linked.apiKey
  const revision = linked.revision
  const start = Date.now()
  let used = false
  async function confirm(allMembers?: number): Promise<Outcome> {
    if (used) return 'blocked'
    used = true
    if (target.type === 'group' && allMembers !== target.member_count) return 'blocked'
    let dispatched = false
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(25000)])
      const live = () =>
        !deadline.aborted &&
        source.settings === settings &&
        source.current() &&
        !settings.privateMode &&
        settings.chesly?.apiKey === token &&
        settings.chesly.revision === revision &&
        settings.chesly.owner.scope === 'full' &&
        Date.now() >= start &&
        Date.now() - start < 60000
      if (!live()) return 'blocked'
      const result = await listCheslyMessages({ ...source, signal: deadline, current: live }, target, 'reply')
      if (!('data' in result) || !unchangedMessages([message], result.data.rows)) return 'blocked'
      const url = CHESLY_API + '/v1/chats/' + target.id + '/messages'
      if (containsStoredKey(url, settings) || !live() || !(await abortable(source.verify(), deadline)) || !live())
        return 'blocked'
      const init: RequestInit = {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
          'Idempotency-Key': crypto.randomUUID(),
        },
        body: JSON.stringify({ text, reply_to: message.id }),
        signal: deadline,
        redirect: 'error',
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      }
      dispatched = true
      const response = await abortable(fetch(url, init), deadline)
      if (response.status !== 201 || response.redirected || !live()) {
        void response.body?.cancel().catch(() => {})
        return 'unknown'
      }
      const sent = receipt.parse(await abortable(limitedBody(response, deadline, 65536).json(), deadline))
      return sent.id !== message.id &&
        sent.chat_id === target.id &&
        sent.reply_to === message.id &&
        sent.text === text &&
        live() &&
        (await abortable(source.verify(), deadline)) &&
        live()
        ? 'accepted'
        : 'unknown'
    } catch {
      return dispatched ? 'unknown' : 'blocked'
    }
  }
  return Object.freeze({ target, message, text, confirm })
}
