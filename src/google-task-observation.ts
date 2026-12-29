import { z } from 'zod'
import { containsAccess } from './calendar'
import type { Settings } from './config'
import { containsStoredKey, escapedStoredKey } from './config'
import { SECRET_FORMATS } from './secret-formats'
import { type SharedTask, validSharedTask } from './task-sync'

const identity = z.object({
  kind: z.literal('tasks#task'),
  id: z.string().regex(/^[A-Za-z0-9_-]{1,512}$/),
  etag: z.string().regex(/^(?:"[!#-~]{1,512}"|[A-Za-z0-9_+/=-]{1,512})$/),
  deleted: z.boolean().optional(),
  assignmentInfo: z.never().optional(),
  recurrence: z.never().optional(),
  recurringTaskId: z.never().optional(),
})
const date = z.strictObject({
  year: z.int().min(1).max(9999),
  month: z.int().min(1).max(12),
  day: z.int().min(1).max(31),
})
const content = z.object({
  title: z.string().min(1).max(1024),
  status: z.enum(['completed', 'needsAction']),
  deadline: z.strictObject({ date }).optional(),
  due: z.iso.datetime({ offset: true }).optional(),
})
export async function googleTaskObservation(input: unknown, settings: Settings, token: string) {
  if (settings.privateMode || !token) return
  const result = identity.safeParse(input)
  if (!result.success) return
  const { id, etag, deleted } = result.data
  const unsafe = (s: string) =>
    containsAccess(s, token) ||
    containsStoredKey(s, settings) ||
    escapedStoredKey(s, settings) ||
    SECRET_FORMATS.some((pattern) => s.search(pattern) >= 0)
  if (unsafe(id) || unsafe(etag)) return
  let value: SharedTask | 'deleted' = 'deleted'
  let scheduled = false
  if (!deleted) {
    const fields = content.safeParse(input)
    if (!fields.success) return
    const { title, status, deadline, due } = fields.data
    const visible = title.replace(/[\s\p{Default_Ignorable_Code_Point}\p{Cf}\u2800]/gu, '')
    if (!visible || visible.includes(token) || containsAccess(title, token) || /[\p{Cc}\p{Bidi_Control}]/u.test(title))
      return
    const d = deadline?.date
    const day = d
      ? [String(d.year).padStart(4, '0'), String(d.month).padStart(2, '0'), String(d.day).padStart(2, '0')].join('-')
      : null
    value = { title, done: status === 'completed', due: day }
    if (!validSharedTask(value, settings)) return
    scheduled = !!due
  }
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(etag))
  const version = Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('')
  return { remote: id, version, value, scheduled }
}
