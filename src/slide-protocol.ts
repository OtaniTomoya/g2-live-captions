import { find } from 'linkifyjs'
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
  // Keep ordinary headings such as AI：概要. Only recognized schemes, not
  // every syntactically possible custom scheme, identify opaque links.
  if (/(?:https?|wss?|data|javascript|file|blob|mailto|tel|sms|ftp|urn|about|geo|intent):\S/iu.test(text)) return false
  // Also cover unlisted and international domains followed by paths.
  if (/[\p{L}\d-]\.[\p{L}\d-]+[/?#]/u.test(text)) return false
  return find(text).length === 0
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
