import { z } from 'zod'
import { containsStoredKey, escapedStoredKey, type Settings } from './config'
import { SECRET_FORMATS } from './secret-formats'
import { type SharedTask, validSharedTask } from './task-sync'

export const todoistId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)
export function unsafeTodoist(value: string, settings: Settings, token: string) {
  return (
    value.includes(token) ||
    containsStoredKey(value, settings) ||
    escapedStoredKey(value, settings) ||
    SECRET_FORMATS.some((re) => value.search(re) >= 0)
  )
}
const activeTask = z.object({
  id: todoistId,
  project_id: todoistId,
  content: z.string().min(1).max(1024),
  updated_at: z.iso.datetime({ offset: true }),
  checked: z.literal(false),
  is_deleted: z.literal(false),
  responsible_uid: z.null(),
  completed_at: z.null(),
  due: z.object({ is_recurring: z.literal(false) }).nullable(),
  deadline: z.object({ date: z.iso.date() }).nullable(),
})
const finishedTask = activeTask.extend({ checked: z.literal(true), completed_at: z.iso.datetime({ offset: true }) })
// A neighbour in the same second may be ineligible for import but must still be a valid completion.
const completionRow = finishedTask.extend({
  responsible_uid: todoistId.nullable(),
  due: z.object({ is_recurring: z.boolean() }).nullable(),
})
function within(timestamp: string, interval: Interval) {
  const time = Date.parse(timestamp)
  return time >= Date.parse(interval.since) && time < Date.parse(interval.until)
}
export function validCompletionRow(input: unknown, project: string, interval: Interval) {
  const row = completionRow.safeParse(input)
  return row.success && row.data.project_id === project && within(row.data.completed_at, interval)
}
export type Interval = { since: string; until: string }
const bound = z.iso.datetime({ precision: 3 })
export function validInterval({ since, until }: Interval) {
  if (!bound.safeParse(since).success || !bound.safeParse(until).success) return false
  const duration = Date.parse(until) - Date.parse(since)
  return duration > 0 && duration <= 28 * 86400000
}
export async function todoistObservation(input: unknown, project: string, settings: Settings, interval?: Interval) {
  const token = settings.todoist?.apiKey
  if (!token || settings.privateMode) return
  const parsed = (interval ? finishedTask : activeTask).safeParse(input)
  if (!parsed.success || parsed.data.project_id !== project) return
  const { id, content: title, deadline, due } = parsed.data
  const completedAt = parsed.data.completed_at
  if (interval) {
    if (!completedAt || !validInterval(interval)) return
    if (!within(completedAt, interval)) return
  }
  const visible = title.replace(/[\s\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu, '')
  const value = { title, due: deadline?.date ?? null, done: parsed.data.checked }
  if (
    !visible ||
    /[\p{Cc}\p{Bidi_Control}]/u.test(title) ||
    [id, project, title, visible].some((s) => unsafeTodoist(s, settings, token)) ||
    !validSharedTask(value, settings)
  )
    return
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(input)))
  const digest = Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('')
  const observed = Math.max(Date.parse(parsed.data.updated_at), completedAt ? Date.parse(completedAt) : 0)
  if (!Number.isSafeInteger(observed) || observed <= 0) return
  const version = 't' + observed + '_' + (completedAt ? Date.parse(completedAt) + '_' : '') + digest
  return { remote: id, version, value, scheduled: !!due, ...(completedAt ? { completedAt } : {}) }
}

export function todoistWriteExclusion(settings: Settings, token: string, value: SharedTask, previousTitle?: string) {
  if (!validSharedTask(value, settings) || value.due?.startsWith('0000-')) return 'unsafe'
  if (value.title === previousTitle) return
  const visible = value.title.replace(/[\s\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu, '')
  if (!visible || unsafeTodoist(visible, settings, token) || unsafeTodoist(value.title, settings, token))
    return 'unsafe'
  if (value.title.length > 1024) return 'length'
  if (value.title.includes('@') || /^\*\s/u.test(value.title)) return 'format'
}
