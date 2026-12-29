import { z } from 'zod'
import { todoistId } from './todoist-observation'

const activity = z.object({
  id: z.int().positive(),
  object_type: z.literal('item'),
  object_id: todoistId,
  parent_project_id: todoistId,
  event_type: z.string().regex(/^[a-z][a-z0-9_]*$/),
  event_date: z.iso.datetime({ offset: true }),
})
const page = z.object({
  results: z.array(activity).max(200),
  next_cursor: z
    .string()
    .regex(/^[!-~]{1,2048}$/)
    .nullable(),
})
export function todoistTimes(version: string) {
  const parts = /^t([1-9][0-9]{0,14})_(?:([1-9][0-9]{0,14})_)?[a-f0-9]{64}$/.exec(version)
  if (!parts) return
  const observed = Number(parts[1])
  const completed = parts[2] ? Number(parts[2]) : null
  if (completed !== null && completed > observed) return
  return { observed, completed }
}
export async function latestDeletion(
  list: string,
  remote: string,
  version: string,
  read: (cursor?: string) => Promise<unknown>,
  unsafe: (cursor: string) => boolean,
) {
  const match = todoistTimes(version)
  if (
    !match ||
    !todoistId.safeParse(list).success ||
    !todoistId.safeParse(remote).success ||
    unsafe(list) ||
    unsafe(remote)
  )
    return
  const floor = match.observed
  const ids = new Set<number>()
  const cursors = new Set<string>()
  let cursor: string | undefined
  let latest: z.infer<typeof activity> | undefined
  let time = -Infinity
  let tied = false
  for (let i = 0; i < 5; i++) {
    const parsed = page.safeParse(await read(cursor))
    if (!parsed.success) return
    for (const row of parsed.data.results) {
      const at = Date.parse(row.event_date)
      if (row.object_id !== remote || row.parent_project_id !== list || ids.has(row.id) || !Number.isFinite(at)) return
      ids.add(row.id)
      if (at === time) tied = true
      if (at > time) {
        time = at
        latest = row
        tied = false
      }
    }
    const next = parsed.data.next_cursor
    if (next === null) {
      if (tied || time <= floor || time >= Date.now() || latest?.event_type !== 'deleted') return
      return { id: latest.id, at: latest.event_date }
    }
    if (unsafe(next) || cursors.has(next) || !parsed.data.results.length) return
    cursors.add(next)
    cursor = next
  }
}
