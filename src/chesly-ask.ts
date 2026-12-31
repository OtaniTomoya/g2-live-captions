import { z } from 'zod'
import type { messagePage } from './chesly-messages'
import { containsStoredKey, type Settings } from './config'
import { longToken, scriptContainsSecret } from './secret-formats'

export type InboxMessage = Awaited<ReturnType<typeof messagePage>>['rows'][number]
export const inboxExcerpts = z
  .array(
    z.strictObject({
      self: z.boolean(),
      edited: z.boolean(),
      truncated: z.boolean(),
      text: z
        .string()
        .min(1)
        .max(4000)
        .refine((s) => s.trim() === s && Array.from(s).length <= 2000 && !/[\p{Bidi_Control}]/u.test(s)),
    }),
  )
  .min(1)
  .max(10)
  .refine((rows) => rows.reduce((total, row) => total + Array.from(row.text).length, 0) <= 6000)
export type Excerpts = z.infer<typeof inboxExcerpts>
export type InboxAsk = { tasks?: 'email' | 'messages'; excerpts: Excerpts; verify: () => Promise<boolean> }
export function projectMessages(selected: InboxMessage[], settings: Settings): Excerpts | null {
  const parsed = inboxExcerpts.safeParse(
    selected.map(({ sender, text, truncated, edited }) => ({ self: sender.is_me, text, truncated, edited })),
  )
  if (!parsed.success || parsed.data.some((row) => unsafeExcerpt(row.text, settings))) return null
  return parsed.data
}
export function unsafeExcerpt(value: string, settings: Settings) {
  return [
    value,
    value.normalize('NFKC'),
    value.replace(/\p{Default_Ignorable_Code_Point}/gu, '').normalize('NFKC'),
  ].some((s) => containsStoredKey(s, settings) || s.search(longToken) >= 0 || scriptContainsSecret(s))
}
export function unchangedMessages(selected: InboxMessage[], fresh: InboxMessage[]) {
  const ids = new Set(selected.map((row) => row.id))
  return (
    ids.size === selected.length &&
    ids.size > 0 &&
    JSON.stringify(fresh.filter((row) => ids.has(row.id))) === JSON.stringify(selected)
  )
}
