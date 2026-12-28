import 'fake-indexeddb/auto'
import { beforeEach, expect, it, vi } from 'vitest'
import { archiveMessage, loadCatalog } from '../src/audio/archive-catalog'
import { newRecoverySecret } from '../src/audio/archive-cipher'
import { AppDB } from '../src/db'
import { ARCHIVE_WORKERS } from '../src/providers'

const origin = 'https://audio.invalid'
const service = { origin, apiKey: newRecoverySecret().replace('g2ar_', 'g2ac_') }
const group = crypto.randomUUID()
const revision = crypto.randomUUID()
const first = { group, interval: crypto.randomUUID(), samples: 10, blocks: 1, complete: 1, created: 1, expires: 1000 }
const list = () =>
  Response.json({ revision, intervals: [first, { ...first, interval: crypto.randomUUID(), complete: 0 }] })
let db: AppDB
const signal = new AbortController().signal
const active = () => true
const fetcher = vi.fn<typeof fetch>()
beforeEach(async () => {
  db = new AppDB(crypto.randomUUID())
  const workers = ARCHIVE_WORKERS as Set<string>
  const saved = [...workers]
  workers.clear()
  workers.add(origin)
  vi.stubGlobal('origin', 'https://app.invalid')
  vi.stubGlobal('fetch', fetcher.mockReset())
  return async () => {
    workers.clear()
    for (const site of saved) workers.add(site)
    vi.unstubAllGlobals()
    await db.delete()
  }
})
it('keeps the reviewed revision and invalidates the selection after conflict', async () => {
  fetcher.mockResolvedValueOnce(list()).mockResolvedValueOnce(new Response(null, { status: 412 }))
  const catalog = await loadCatalog(db, service, signal, active)
  expect(catalog.groups).toHaveLength(1)
  expect(catalog.groups[0]?.rows).toHaveLength(2)
  await expect(catalog.remove(group)).rejects.toMatchObject({ reason: 'changed' })
  await expect(catalog.remove(null)).rejects.toMatchObject({ reason: 'changed' })
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(JSON.parse(new Headers(fetcher.mock.calls[1]?.[1]?.headers).get('x-archive-command')!)).toEqual({
    op: 'remove',
    group,
    revision,
  })
})
it('removes pending records only for this origin after acknowledged wipe', async () => {
  const pending = crypto.randomUUID()
  const other = { group: crypto.randomUUID(), origin: 'https://other.invalid' }
  await db.recordingRemovals.bulkAdd([{ group: pending, origin }, other])
  fetcher.mockResolvedValueOnce(list()).mockResolvedValueOnce(new Response(null, { status: 204 }))
  const catalog = await loadCatalog(db, service, signal, active)
  expect(catalog.groups).toHaveLength(2)
  expect(catalog.groups.find((g) => g.id === pending)?.pending).toBe(true)
  await catalog.remove(null)
  expect(await db.recordingRemovals.toArray()).toEqual([other])
})
it('refuses deletion after exit and suppresses raw errors', async () => {
  fetcher.mockResolvedValueOnce(list())
  const controller = new AbortController()
  const catalog = await loadCatalog(db, service, controller.signal, active)
  controller.abort()
  await expect(catalog.remove(group)).rejects.toMatchObject({ reason: 'cancelled' })
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(archiveMessage(Error(service.apiKey), true)).not.toContain(service.apiKey)
})
it('does not refresh a revision implicitly for a pending group', async () => {
  await db.recordingRemovals.add({ group, origin })
  fetcher.mockResolvedValueOnce(list()).mockResolvedValueOnce(new Response(null, { status: 412 }))
  const catalog = await loadCatalog(db, service, signal, active)
  await expect(catalog.remove(group)).rejects.toMatchObject({ reason: 'changed' })
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(await db.recordingRemovals.get(group)).toBeDefined()
})
it.each([group, null])('clears a removal queued after loading the approved group (%s)', async (target) => {
  fetcher.mockResolvedValueOnce(list()).mockResolvedValueOnce(new Response(null, { status: 204 }))
  const catalog = await loadCatalog(db, service, signal, active)
  await db.recordingRemovals.add({ group, origin })
  await catalog.remove(target)
  expect(await db.recordingRemovals.count()).toBe(0)
})
it('clears absent groups queued before wipe but preserves later and unrelated removals', async () => {
  const expired = { group: crypto.randomUUID(), origin }
  const later = { group: crypto.randomUUID(), origin }
  const other = { group: crypto.randomUUID(), origin: 'https://other.invalid' }
  fetcher.mockResolvedValueOnce(Response.json({ revision, intervals: [] })).mockImplementationOnce(async () => {
    await db.recordingRemovals.add(later)
    return new Response(null, { status: 204 })
  })
  const catalog = await loadCatalog(db, service, signal, active)
  await db.recordingRemovals.bulkAdd([expired, other])
  await catalog.remove(null)
  expect(await db.recordingRemovals.get(expired.group)).toBeUndefined()
  expect(await db.recordingRemovals.bulkGet([later.group, other.group])).toEqual([later, other])
})
