import { z } from 'zod'
import { type AppDB, hasVisibleText, participantName } from './db'
import { type Result, TaskExpired } from './tasks'

export const noteFields = z.object({
  title: participantName,
  body: z
    .string()
    .transform((s) => s.replace(/\r\n?/g, '\n'))
    .refine((s) => Array.from(s).length <= 4000 && !/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(s.replace(/\n/g, '')))
    .transform((s) => s.trim())
    .refine(hasVisibleText),
})
export type Fields = z.infer<typeof noteFields>
export type Kind = 'self' | 'topic' | 'note'
export type Note = Fields & { correction?: true; id: string; kind: Kind; version: string; updatedAt: number }
export const heading = '自己紹介'
export const epoch = async (db: AppDB) => (await db.noteEpoch.get('current'))?.token ?? ''
export function noteSnapshot(db: AppDB) {
  return db.transaction('r', db.notes, db.noteEpoch, db.deletion, async () => {
    if (await db.deletion.get('all')) throw new Error()
    return { generation: await epoch(db), rows: (await db.notes.toArray()).sort((a, b) => b.updatedAt - a.updatedAt) }
  })
}
export function writeNote(
  db: AppDB,
  kind: Kind,
  before: Note | undefined,
  fields: Fields | null,
  active: () => boolean,
  generation: string,
): Promise<Result> {
  return db.transaction('rw', db.notes, db.noteEpoch, db.deletion, async (): Promise<Result> => {
    const id = kind === 'self' ? 'self' : (before?.id ?? crypto.randomUUID())
    const current = await db.notes.get(id)
    if (
      (await db.deletion.get('all')) ||
      (await epoch(db)) !== generation ||
      current?.version !== before?.version ||
      (before && (before.kind !== kind || before.id !== id || current?.kind !== kind))
    )
      return 'changed'
    if (!active()) return 'expired'
    if (fields) {
      const result = noteFields.safeParse({ ...fields, title: kind === 'self' ? heading : fields.title })
      if (!result.success) return 'invalid'
      await db.notes.put({ ...result.data, id, kind, version: crypto.randomUUID(), updatedAt: Date.now() })
    } else if (before) await db.notes.delete(id)
    else return 'invalid'
    if (!active()) throw new TaskExpired()
    return 'saved'
  })
}
