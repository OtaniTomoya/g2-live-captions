import { z } from 'zod'

export const backupCredentialSchema = z
  .string()
  .regex(/^g2bc_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/)
  .refine((v) => new Set(v.slice(5)).size >= 8)
export const backupRecoverySchema = z
  .string()
  .regex(/^g2bk_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/)
  .refine((v) => new Set(v.slice(5)).size >= 8)
export const backupLifetime = 730 * 86400000
export const backupGenerations = 8
export const backupLimit = 8 * 1024 * 1024
// 12 byte IV and 16 byte authentication tag.
const size = z
  .int()
  .min(29)
  .max(backupLimit + 28)
const id = z.uuidv4().toLowerCase()
export const backupCommand = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('list') }),
  z.strictObject({ op: z.literal('put'), id, revision: id, size }),
  z.strictObject({ op: z.literal('read'), id, revision: id }),
  z.strictObject({ op: z.literal('remove'), id, revision: id }),
  z.strictObject({ op: z.literal('wipe'), revision: id }),
])
export type BackupCommand = z.infer<typeof backupCommand>
export const backupGeneration = z
  .strictObject({ id, base: id, created: z.int().nonnegative(), expires: z.int().positive(), size })
  .refine((row) => row.expires === row.created + backupLifetime)
export const backupList = z
  .strictObject({ revision: id, generations: z.array(backupGeneration).max(backupGenerations) })
  .refine((r) => new Set(r.generations.map((g) => g.id)).size === r.generations.length)
