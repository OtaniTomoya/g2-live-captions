import { z } from 'zod'

export const browserKey = z
  .string()
  .regex(/^g2br_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/)
  .refine((s) => new Set(s.slice(5)).size >= 8)
export const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
export const pairingCode = z.string().regex(new RegExp('^[' + alphabet + ']{6}$'))
const point = z.string().regex(/^04[0-9a-f]{128}$/)
const enc = z.strictObject({ type: z.literal('enc'), enc: point })
const id = z.int().min(1).max(0xffffffff)
const ack = z.strictObject({ type: z.literal('ack'), id })
export const control = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('mailStart'), media: z.literal('audio').optional(), key: browserKey }),
  z.strictObject({ type: z.literal('mailJoin'), media: z.literal('audio').optional(), publicKey: point }),
  z.strictObject({ type: z.literal('invite') }),
  z.strictObject({ type: z.literal('start'), media: z.literal('audio').optional(), key: browserKey }),
  z.strictObject({
    type: z.literal('join'),
    media: z.literal('audio').optional(),
    code: pairingCode,
    publicKey: point,
  }),
  enc,
  ack,
  z.strictObject({ type: z.literal('reject'), id }),
  z.strictObject({ type: z.literal('approve') }),
  z.strictObject({ type: z.literal('ping') }),
])
export const relayOutput = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('mailOpen') }),
  z.strictObject({ type: z.literal('mailPair') }),
  z.strictObject({ type: z.literal('mailSent') }),
  z.strictObject({ type: z.literal('mailApproved'), code: pairingCode }),
  z.strictObject({ type: z.literal('offer'), code: pairingCode }),
  z.strictObject({ type: z.literal('recipient'), publicKey: point }),
  enc,
  ack,
  z.strictObject({ type: z.literal('ready') }),
  z.strictObject({ type: z.literal('pong') }),
])
export type RelayOutput = z.infer<typeof relayOutput>
export const maxImageFrame = 4 + 2 * 1024 * 1024 + 16

export const audioSamples = 640
export const audioFrameBytes = 4 + 4 + audioSamples * 2 + 16
export const audioWindow = 25
export const audioReceiptMs = 2000
