import { z } from 'zod'
import { textProblem } from './file-text'
import { scriptContainsSecret } from './secret-formats'

export const presenterKey = z.string().regex(/^g2sl_[A-Za-z0-9_-]{43}$/)
const code = z.string().regex(/^\d{8}$/)
const compare = z.string().regex(/^\d{6}$/)
const page = z.int().min(1).max(10000)
const revision = z.int().positive()
const move = z.strictObject({ type: z.literal('move'), revision, page, delta: z.union([z.literal(-1), z.literal(1)]) })
const observe = z
  .strictObject({
    type: z.literal('observe'),
    revision,
    page,
    total: page,
    ack: z.int().nonnegative(),
    notes: z
      .string()
      .max(4096)
      .refine(
        (s) =>
          !s ||
          (!textProblem(s) &&
            !scriptContainsSecret(s) &&
            !/(?:[a-z]+:\/\/|www\.|[\p{L}\d-]+\.[a-z]{2,}\b)/iu.test(s.normalize('NFKC'))),
      ),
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
