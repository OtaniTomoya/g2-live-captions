import { z } from 'zod'
export const inboxRef = z.strictObject({
  id: z
    .string()
    .max(160)
    .regex(/^acct_[a-zA-Z0-9_-]+$/),
  network: z
    .string()
    .max(80)
    .regex(/^[A-Za-z0-9._-]+$/),
})
// GET /v1/chats accepts narrower query parameters than the accounts response.
export const queryInbox = inboxRef.refine((a) => a.id.length <= 64 && a.network.length <= 32)
export const inboxGrant = z.strictObject({
  mode: z.string().min(1).max(64),
  name: z.string().min(1).max(16),
  revision: z.uuidv4(),
  consent: z.uuidv4(),
  accounts: z
    .array(queryInbox)
    .min(1)
    .max(100)
    .refine((rows) => new Set(rows.map((a) => a.id)).size === rows.length),
})
