import { z } from 'zod'

export const archiveCredential = z
  .string()
  .regex(/^g2ac_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/)
  .refine((v) => new Set(v.slice(5)).size >= 8)
export const recoverySecret = z
  .string()
  .regex(/^g2ar_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/)
  .refine((v) => new Set(v.slice(5)).size >= 8)
export const samplesPerHour = 16000 * 3600
export const blockSamples = 32000
export const maxIntervals = 360
export const archiveId = z.uuidv4().toLowerCase()
const id = archiveId
const seq = z
  .int()
  .min(0)
  .max(samplesPerHour / blockSamples)
export const archiveCommand = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('list') }),
  z.strictObject({ op: z.literal('open'), revision: id, group: id, days: z.int().min(1).max(30) }),
  z.strictObject({ op: z.literal('append'), interval: id, seq, samples: z.int().min(1).max(blockSamples) }),
  z.strictObject({ op: z.literal('seal'), interval: id, seq }),
  z.strictObject({ op: z.literal('read'), interval: id, seq }),
  z.strictObject({ op: z.literal('remove'), group: id, revision: id }),
  z.strictObject({ op: z.literal('wipe'), revision: id }),
])
export type ArchiveCommand = z.infer<typeof archiveCommand>
export const archiveRow = z.strictObject({
  interval: id,
  group: id,
  created: z.int().nonnegative(),
  expires: z.int().positive(),
  blocks: seq,
  samples: z.int().min(0).max(samplesPerHour),
  complete: z.union([z.literal(0), z.literal(1)]),
})
export const archiveIndex = z.strictObject({ revision: id, intervals: z.array(archiveRow).max(maxIntervals) })
// 12-byte IV, encrypted 8-byte capture time and PCM (or terminal sample count), 16-byte tag.
export const sealedBytes = (samples: number) => 36 + samples * 2
