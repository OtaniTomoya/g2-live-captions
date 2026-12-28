import { z } from 'zod'
import { textProblem } from './file-text'
import { scriptContainsSecret } from './secret-formats'

export const presenterKey = z.string().regex(/^g2sl_[A-Za-z0-9_-]{43}$/)
const code = z.string().regex(/^\d{8}$/)
const compare = z.string().regex(/^\d{6}$/)
const page = z.int().min(1).max(10000)
const revision = z.int().positive()
const move = z.strictObject({ type: z.literal('move'), revision, page, delta: z.union([z.literal(-1), z.literal(1)]) })
function safeNotes(notes: string) {
  if (!notes) return true
  const text = notes.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '')
  if (textProblem(notes) || scriptContainsSecret(text) || /(?:\/\/|www\.)/i.test(text)) return false
  // A URI need not contain two slashes. Include schemes embedded in Japanese prose.
  for (const [candidate] of text.matchAll(/[a-z][a-z0-9+.-]*:\S+/gi)) {
    if (URL.canParse(candidate)) return false
  }
  // Allow file references and technology names without a path or query.
  for (const [, suffix, tail] of text.matchAll(/[\p{L}\d-]+\.([a-z]{2,63})\b([/?#:]?)/giu)) {
    if (tail || !/^(?:js|pdf|docx?|xlsx?|pptx?|txt|md|csv|png|jpe?g|svg|gif|json)$/i.test(suffix!)) return false
  }
  return true
}
const observe = z
  .strictObject({
    type: z.literal('observe'),
    revision,
    page,
    total: page,
    ack: z.int().nonnegative(),
    notes: z.string().max(4096).refine(safeNotes),
  })
  .refine((s) => s.page <= s.total)
const ping = z.strictObject({ type: z.literal('ping') })
export const presenterInput = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('start'), key: presenterKey }),
  z.strictObject({ type: z.literal('approve'), compare }),
  observe,
  ping,
])
export const phoneInput = z.discriminatedUnion('type', [z.strictObject({ type: z.literal('join'), code }), move, ping])
export const relayOutput = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('offer'), code }),
  z.strictObject({ type: z.literal('verify'), compare }),
  z.strictObject({ type: z.literal('ready') }),
  z.strictObject({ type: z.literal('pong') }),
  move.extend({ id: revision }),
  observe,
])
export type RelayOutput = z.infer<typeof relayOutput>
