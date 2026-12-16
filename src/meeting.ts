import { z } from 'zod'
import type { AppDB } from './db'
import { localDay } from './db'

const snapshot = z.strictObject({
  sessionId: z.string().min(1),
  startedAt: z.number().int(),
  generation: z.string().min(1),
  zone: z.string().min(1),
  day: z.string(),
  text: z
    .string()
    .min(1)
    .max(2000)
    .refine((t) => Array.from(t).length <= 1000),
})
export type Meeting = z.infer<typeof snapshot>
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone

export function selectMeeting(
  sessionId: string,
  startedAt: number,
  generation: () => string | undefined,
  read: () => string,
): Meeting | undefined {
  try {
    const connection = generation()
    if (!connection) return
    const text = read()
    if (!text.trim()) return
    return snapshot.parse({
      sessionId,
      startedAt,
      generation: connection,
      zone: zone(),
      day: localDay(startedAt),
      text,
    })
  } catch {
    return
  }
}

export function currentMeeting(m: Meeting, now: number, generation: () => string | undefined) {
  try {
    return now >= m.startedAt && localDay(now) === m.day && m.zone === zone() && generation() === m.generation
  } catch {
    return false
  }
}

export async function restoreMeeting(
  db: AppDB,
  sessionId: string | undefined,
  startedAt: number | undefined,
  now: number,
  generation: () => string | undefined,
) {
  return db
    .transaction('rw', db.meetings, async () => {
      let found: Meeting | undefined
      await db.meetings
        .toCollection()
        .filter((row) => {
          const parsed = snapshot.safeParse(row)
          if (
            !parsed.success ||
            row.sessionId !== sessionId ||
            row.startedAt !== startedAt ||
            row.day !== localDay(row.startedAt) ||
            !currentMeeting(row, now, generation)
          )
            return true
          found = parsed.data
          return false
        })
        .delete()
      return found
    })
    .catch(() => undefined)
}

// Do not let a failed delete leave a readable snapshot. Use separate transactions so
// a rolled-back cleanup cannot undo the redaction. A concurrent deletion always wins.
export async function discardMeeting(db: AppDB, id: string) {
  try {
    await db.meetings.delete(id)
  } catch {
    await db.meetings.update(id, { text: '' }).catch(() => {})
    await db.meetings.delete(id).catch(() => {})
  }
}
