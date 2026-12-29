import { z } from 'zod'
import { googleTaskObservation } from './google-task-observation'
import { type Failure, type Source, taskReader } from './google-task-read'
import { TASKS_API } from './providers'
import { SECRET_FORMATS } from './secret-formats'

export const googleId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,512}$/)
  .refine((s) => !SECRET_FORMATS.some((pattern) => s.search(pattern) >= 0))
export const googlePage = z.object({
  kind: z.literal('tasks#tasks'),
  items: z
    .array(z.looseObject({ id: googleId }))
    .max(100)
    .default([]),
  nextPageToken: z
    .string()
    .regex(/^[!-~]{1,2048}$/)
    .optional(),
})
export type Item = NonNullable<Awaited<ReturnType<typeof googleTaskObservation>>>
type Result<T> = Promise<T | { error: Failure }>
type Page = { items: Item[]; unsupported: number; incomplete: boolean; next?: (renewed?: Source) => Result<Page> }
export const googleFields = 'id,kind,etag,title,status,due,deadline,deleted,assignmentInfo'
export function googleTaskItems(source: Source, list: string, view: 'sync' | 'open' = 'sync') {
  const { live, unsafe, get, failure } = taskReader(source)
  const { token, settings } = source
  function url(remote?: string) {
    if (
      !googleId.safeParse(list).success ||
      unsafe(list) ||
      (remote !== undefined && (!googleId.safeParse(remote).success || unsafe(remote)))
    )
      throw 'unsafe'
    return new URL(TASKS_API + '/tasks/v1/lists/' + list + '/tasks' + (remote === undefined ? '' : '/' + remote))
  }
  async function read(remote: string): Result<Item> {
    try {
      const path = url(remote)
      path.searchParams.set('fields', googleFields)
      const item = await googleTaskObservation(await get(path.href), settings, token)
      if (!live()) throw 'cancelled'
      if (!item || item.remote !== remote) throw 'changed'
      return item
    } catch (error) {
      return failure(error)
    }
  }
  async function load(
    cursor?: string,
    seen = new Set<string>(),
    tokens = new Set<string>(),
    access = source,
  ): Result<Page> {
    if (access.account !== source.account || access.signal !== source.signal || access.settings !== source.settings)
      return { error: 'cancelled' }
    const { live, get, unsafe, failure } = taskReader(access)
    const { token } = access
    try {
      const path = url()
      path.search = new URLSearchParams({
        maxResults: '100',
        showCompleted: String(view === 'sync'),
        showHidden: String(view === 'sync'),
        showDeleted: String(view === 'sync'),
        showAssigned: 'false',
        fields: 'kind,nextPageToken,items(' + googleFields + (view === 'open' ? ',hidden' : '') + ')',
      }).toString()
      if (cursor && unsafe(cursor)) throw 'unsafe'
      if (cursor) path.searchParams.set('pageToken', cursor)
      const result = googlePage.parse(await get(path.href))
      const ids = new Set(seen)
      const items: Item[] = []
      for (const row of result.items) {
        if (ids.has(row.id)) throw 'changed'
        if (unsafe(row.id)) throw 'unsafe'
        ids.add(row.id)
        const item = await googleTaskObservation(row, settings, token)
        if (!live()) throw 'cancelled'
        if (
          item &&
          (view === 'sync' ||
            (item.value !== 'deleted' && !item.value.done && (row.hidden === undefined || row.hidden === false)))
        )
          items.push(item)
      }
      const next = result.nextPageToken
      if (next && (unsafe(next) || tokens.has(next))) throw 'unsafe'
      const incomplete = !!next && tokens.size >= 99
      return {
        items,
        unsupported: result.items.length - items.length,
        incomplete,
        ...(next && !incomplete
          ? { next: (renewed = access) => load(next, ids, new Set(tokens).add(next), renewed) }
          : {}),
      }
    } catch (error) {
      return failure(error)
    }
  }
  async function verify(review: Item): Result<Item> {
    const before = structuredClone(review)
    const latest = await read(before.remote)
    if ('error' in latest) return latest
    if (!live()) return { error: 'cancelled' }
    const a = before.value,
      b = latest.value
    const unchanged =
      a === 'deleted' || b === 'deleted' ? a === b : a.done === b.done && a.title === b.title && a.due === b.due
    if (!unchanged || before.version !== latest.version || before.scheduled !== latest.scheduled)
      return { error: 'changed' }
    return latest
  }
  return { service: 'google' as const, account: source.account, list, load: () => load(), read, verify }
}
