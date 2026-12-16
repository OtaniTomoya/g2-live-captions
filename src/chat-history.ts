import { z } from 'zod'
import type { AppDB } from './db'
import { epoch } from './notes'
import type { Turn } from './phone-chat'

const stored = z.object({
  id: z.string(),
  at: z.number(),
  question: z.string().max(2000),
  answer: z.object({
    text: z.string().max(16000),
    code: z.string().max(8192).optional(),
    notice: z.string().max(200).optional(),
  }),
})
export type SavedChat = z.infer<typeof stored>
export const lifetimeMs = 48 * 3600000

export function saveChat(
  db: AppDB,
  turn: Turn,
  at: number,
  generation: string,
  check: () => void,
  signal?: AbortSignal,
) {
  let pending: IDBTransaction | undefined
  const abort = () => {
    // Once the native commit has started it may already be irreversible.
    try {
      pending?.abort()
    } catch {}
  }
  return db
    .transaction('rw', db.chats, db.noteEpoch, db.deletion, async (tx) => {
      pending = tx.idbtrans
      signal?.addEventListener('abort', abort, { once: true })
      check()
      if ((await db.deletion.count()) || generation !== (await epoch(db))) throw new Error()
      check()
      const { text, code, notice } = turn.answer
      await db.chats.add({
        id: crypto.randomUUID(),
        at,
        question: turn.question,
        answer: { text, ...(code && { code }), ...(!code && notice && { notice }) },
      })
      check()
    })
    .finally(() => signal?.removeEventListener('abort', abort))
}

export function purgeChats(db: AppDB, now: number) {
  return db.chats
    .where('at')
    .belowOrEqual(now - lifetimeMs)
    .delete()
}

export function chatPage(db: AppDB, now: number, page: number) {
  return db.transaction('r', db.chats, db.deletion, async () => {
    if (await db.deletion.get('all')) throw new Error()
    const rows = await db.chats
      .where('at')
      .above(now - lifetimeMs)
      .reverse()
      .offset(page * 10)
      .limit(11)
      .toArray()
    return stored.array().parse(rows)
  })
}
