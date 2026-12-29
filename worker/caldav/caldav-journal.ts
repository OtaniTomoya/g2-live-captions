// Instantiate once per dedicated g2 account in the authenticated CalDAV server.
// All mutations go through mutate under the server's exclusive collection lock.
import { z } from 'zod'

const listName = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const memberName = z.string().regex(/^[A-Za-z0-9_-]{1,128}\.ics$/)
const beforeDelete = z.strictObject({
  uid: z.string().regex(/^[A-Za-z0-9_.@:-]{1,255}$/),
  etag: z.string().regex(/^"[!#-~]{1,512}"$/),
})
const lifetime = 24 * 60 * 60 * 1000
type RecordEntry = {
  collection: string
  at: number
  wall: number
  timer: ReturnType<typeof setTimeout>
  remote: string
  version: string
  event: string
}
async function digest(text: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('')
}
export function deletionJournal() {
  const entries = new Map<string, RecordEntry>()
  let writing = false
  function discard(key: string) {
    const row = entries.get(key)
    if (row) clearTimeout(row.timer)
    entries.delete(key)
  }
  function expire(key: string, event: string) {
    return setTimeout(() => {
      if (entries.get(key)?.event === event) discard(key)
    }, lifetime)
  }
  let lastWall = -Infinity
  let lastTick = -Infinity
  function prune() {
    const now = performance.now(),
      wall = Date.now()
    const rollback = now < lastTick || wall < lastWall
    lastWall = wall
    lastTick = now
    for (const [key, row] of entries)
      if (rollback || now - row.at >= lifetime || wall - row.wall >= lifetime) discard(key)
    return { at: now, wall }
  }
  async function mutate(
    list: string,
    member: string,
    operation: 'PUT' | 'DELETE',
    commit: () => Promise<{ response: Response; deleted?: { uid: string; etag: string } }>,
  ) {
    if (writing) throw Error()
    if (
      !listName.safeParse(list).success ||
      !memberName.safeParse(member).success ||
      !['PUT', 'DELETE'].includes(operation)
    )
      throw Error()
    prune()
    writing = true
    try {
      const key = await digest(JSON.stringify([list, member]))
      const collection = await digest(list)
      // A PUT at another path could recreate the same UID.
      if (operation === 'PUT') {
        for (const [other, row] of entries) if (row.collection === collection) discard(other)
      } else discard(key)
      const { response, deleted } = await commit()
      if (operation === 'DELETE' && response.status === 204 && !response.redirected) {
        const data = beforeDelete.safeParse(deleted)
        if (data.success) {
          const remote = await digest(JSON.stringify([list, member, data.data.uid]))
          const version = await digest(data.data.etag)
          const time = prune()
          if (entries.size >= 100) {
            const oldest = entries.keys().next()
            if (!oldest.done) discard(oldest.value)
          }
          const event = crypto.randomUUID()
          entries.set(key, {
            collection,
            remote,
            version,
            event,
            ...time,
            timer: expire(key, event),
          })
        }
      }
      return response
    } finally {
      writing = false
      prune()
    }
  }
  async function read(list: string) {
    if (!listName.safeParse(list).success) throw Error()
    const collection = await digest(list)
    if (writing) throw Error()
    prune()
    const removed = Array.from(entries.values())
      .filter((e) => e.collection === collection)
      .map(({ remote, version, event }) => ({ remote, version, event }))
    return Response.json({ list, removed }, { headers: { 'Cache-Control': 'no-store' } })
  }
  return { mutate, read }
}

// Install once behind the server's exclusive lock for this dedicated account.
type TaskStore = {
  authorize: (request: Request, list: string) => Promise<boolean>
  current: (list: string, member: string) => Promise<{ uid: string; etag: string } | null>
  conditionalDelete: (request: Request, list: string, member: string) => Promise<Response>
  conditionalPut: (request: Request, list: string, member: string) => Promise<Response>
}
export function taskJournalHandler(store: TaskStore) {
  const journal = deletionJournal()
  return async (request: Request) => {
    const deny = (status: number) => new Response(null, { status, headers: { 'Cache-Control': 'no-store' } })
    try {
      const url = new URL(request.url)
      const [, base, list, member, ...rest] = url.pathname.split('/')
      if (
        url.search ||
        url.hash ||
        base !== 'tasks' ||
        !list ||
        !member ||
        rest.length ||
        !listName.safeParse(list).success
      )
        return deny(404)
      if (!(await store.authorize(request, list))) return deny(403)
      if (member === '.deleted.json' && request.method === 'GET') return await journal.read(list)
      if (!memberName.safeParse(member)) return deny(404)
      if (request.method === 'PUT')
        return await journal.mutate(list, member, 'PUT', async () => ({
          response: await store.conditionalPut(request, list, member),
        }))
      if (request.method !== 'DELETE') return deny(405)
      return await journal.mutate(list, member, 'DELETE', async () => {
        const prior = await store.current(list, member)
        if (!prior) return { response: deny(404) }
        const deleted = { uid: prior.uid, etag: prior.etag }
        if (!beforeDelete.safeParse(deleted).success || request.headers.get('If-Match') !== deleted.etag)
          return { response: deny(412) }
        return { response: await store.conditionalDelete(request, list, member), deleted }
      })
    } catch {
      return deny(503)
    }
  }
}
