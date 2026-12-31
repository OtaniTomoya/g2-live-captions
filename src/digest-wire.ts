import { z } from 'zod'
import { longToken, scriptContainsSecret } from './secret-formats'
export const digestZone = z
  .string()
  .max(128)
  .regex(/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*$/)
  .refine((zone) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: zone })
      return true
    } catch {
      return false
    }
  })
export const digestKey = z.string().regex(/^g2dg_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/)
export const digestTitle = z
  .string()
  .min(1)
  .max(160)
  .refine(
    (t) =>
      t === t.trim() &&
      Array.from(t).length <= 80 &&
      !/[\p{C}\p{Zl}\p{Zp}]/u.test(t) &&
      !scriptContainsSecret(t) &&
      t.normalize('NFKC').search(longToken) < 0,
  )
export function morningDay(zone: string, now: number) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now)
  const part = (name: string) => parts.find((p) => p.type === name)?.value
  const hour = Number(part('hour'))
  return hour >= 6 && hour < 12 ? [part('year'), part('month'), part('day')].join('-') : undefined
}
