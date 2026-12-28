import 'fake-indexeddb/auto'
import { beforeEach, expect, it, vi } from 'vitest'
import { recordAudio, removeAudio, storeAudio } from '../src/audio/archive'
import { newRecoverySecret } from '../src/audio/archive-cipher'
import { recordingGroup, removePendingRecording } from '../src/audio/archive-groups'
import { AppDB, deleteAllData, deleteSession, finalizeSession } from '../src/db'
import { ARCHIVE_WORKERS } from '../src/providers'
import { reconcile } from '../src/retention'
import { session } from './helpers/lifecycle'

const origin = 'https://archive.invalid'
const service = { origin, apiKey: newRecoverySecret().replace('g2ar_', 'g2ac_') }
let db: AppDB
const active = () => true
const group = () => recordingGroup(db, 'a', 0, origin, active)
const signal = new AbortController().signal
const fetcher = vi.fn<typeof fetch>()
beforeEach(async () => {
  db = new AppDB(crypto.randomUUID())
  await db.sessions.bulkAdd([session('a'), session('b')])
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
it('links concurrent requests once and refuses stale sessions and destinations', async () => {
  const [first, second] = await Promise.all([group(), group()])
  expect(first).toBe(second)
  expect(first).not.toBe(await recordingGroup(db, 'b', 0, origin, active))
  await expect(recordingGroup(db, 'a', 1, origin, active)).rejects.toThrow()
  await expect(recordingGroup(db, 'a', 0, 'https://other.invalid', active)).rejects.toThrow()
  await expect(recordingGroup(db, 'a', 0, origin, () => false)).rejects.toThrow()
  await finalizeSession(db, 'a', 5000)
  await expect(group()).rejects.toThrow()
})
it.each(['recording', 'session', 'retention'])('moves a linked group to pending on %s deletion', async (kind) => {
  const id = await group()
  await storeAudio(db, 'a', 0, 'local', 500, signal, { pcm: Int16Array.of(1), at: 1 })
  await finalizeSession(db, 'a', 5000)
  if (kind === 'recording') await removeAudio(db, 'a')
  if (kind === 'session') await deleteSession(db, 'a')
  if (kind === 'retention') {
    await reconcile(db, { days: 30, active, revision: undefined }, () => 31 * 86400000)
    for (let n = 32; n <= 38; n++) await reconcile(db, undefined, () => n * 86400000)
  }
  expect(await db.recordingLinks.count()).toBe(0)
  expect(await db.recordingRemovals.toArray()).toEqual([{ origin, group: id }])
  expect(fetcher).not.toHaveBeenCalled()
})
it('keeps the pending group after conflict, retries even when absent and clears on acknowledgement', async () => {
  const id = await group()
  const pending = () => removePendingRecording(db, service, id, signal, active)
  await expect(pending()).rejects.toThrow()
  await deleteSession(db, 'a')
  await expect(
    removePendingRecording(db, { ...service, origin: 'https://other.invalid' }, id, signal, active),
  ).rejects.toThrow()
  expect(fetcher).not.toHaveBeenCalled()
  const revision = crypto.randomUUID()
  const list = () => Response.json({ revision, intervals: [] })
  fetcher
    .mockResolvedValueOnce(list())
    .mockResolvedValueOnce(new Response(null, { status: 412 }))
    .mockResolvedValueOnce(list())
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  await expect(pending()).rejects.toThrow()
  expect(await db.recordingRemovals.count()).toBe(1)
  await pending()
  expect(await db.recordingRemovals.count()).toBe(0)
  expect(JSON.parse(new Headers(fetcher.mock.calls[3]?.[1]?.headers).get('x-archive-command')!)).toEqual({
    op: 'remove',
    revision,
    group: id,
  })
})
it('clears all local links on local reset and refuses an in-flight removal', async () => {
  const id = await group()
  await deleteSession(db, 'a')
  await recordingGroup(db, 'b', 0, origin, active)
  fetcher.mockImplementationOnce(async () => {
    await deleteAllData(db)
    return Response.json({ revision: crypto.randomUUID(), intervals: [] })
  })
  await expect(removePendingRecording(db, service, id, signal, active)).rejects.toThrow()
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(await db.recordingLinks.count()).toBe(0)
  expect(await db.recordingRemovals.count()).toBe(0)
})

it('clears unused links on empty finalization without queuing a network request', async () => {
  await group()
  expect(await finalizeSession(db, 'a', 5000)).toBe('deleted')
  expect(await db.recordingLinks.count()).toBe(0)
  expect(await db.recordingRemovals.count()).toBe(0)
})
it('rolls back local deletion when a removal cannot be queued', async () => {
  const id = await group()
  await storeAudio(db, 'a', 0, 'local', 500, signal, { pcm: Int16Array.of(1), at: 1 })
  await finalizeSession(db, 'a', 5000)
  vi.spyOn(db.recordingRemovals, 'add').mockRejectedValueOnce(Error())
  await expect(deleteSession(db, 'a')).rejects.toThrow()
  expect(await db.sessions.get('a')).toBeDefined()
  expect(await db.audioInfo.get('a')).toBeDefined()
  expect(await db.audioChunks.count()).toBe(1)
  expect(await db.recordingLinks.get(id)).toBeDefined()
})
it('does not block finalization if cleanup of an unused link fails', async () => {
  await group()
  db.recordingLinks.hook('deleting', () => {
    throw Error()
  })
  expect(await finalizeSession(db, 'a', 5000)).toBe('deleted')
  expect(await db.sessions.get('a')).toBeUndefined()
})
it('uses the displayed revision without automatically refreshing it', async () => {
  const id = await group()
  const revision = crypto.randomUUID()
  await deleteSession(db, 'a')
  fetcher.mockResolvedValueOnce(new Response(null, { status: 412 }))
  await expect(removePendingRecording(db, service, id, signal, active, revision)).rejects.toMatchObject({
    reason: 'changed',
  })
  expect(fetcher).toHaveBeenCalledOnce()
  expect(await db.recordingRemovals.get(id)).toBeDefined()
})
it('stops before sending a block if its session is removed during open', async () => {
  const id = await group()
  fetcher.mockImplementationOnce(async () => {
    await deleteSession(db, 'a')
    return Response.json({ interval: crypto.randomUUID() }, { status: 201 })
  })
  const fault = vi.fn()
  const audio = recordAudio(db, 'a', 0, 500, fault, {
    group: id,
    days: 1,
    service,
    signal,
    active,
    secret: newRecoverySecret(),
    revision: crypto.randomUUID(),
  })
  audio.push({ at: 3000, samples: new Int16Array(32000) })
  expect(await audio.uploaded).toBe('failed')
  expect(fetcher).toHaveBeenCalledOnce()
  expect(await db.recordingRemovals.get(id)).toEqual({ group: id, origin })
  expect(await audio.stop()).toBe(false)
  expect(fault).toHaveBeenCalledOnce()
})
it('retries a pending removal after reopening the database', async () => {
  const id = await group()
  await deleteSession(db, 'a')
  db.close()
  db = new AppDB(db.name)
  fetcher
    .mockResolvedValueOnce(Response.json({ intervals: [], revision: crypto.randomUUID() }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  await removePendingRecording(db, service, id, signal, active)
  expect(await db.recordingRemovals.count()).toBe(0)
  expect(fetcher).toHaveBeenCalledTimes(2)
})

import { prepareRecording } from '../src/audio/archive-prepare'

const choice = { service, secret: newRecoverySecret(), days: 7 as const }
const revision = crypto.randomUUID()
const response = () => Response.json({ revision, intervals: [] })
it('reserves only the current session and never opens an audio interval during setup', async () => {
  fetcher.mockResolvedValueOnce(response())
  const grant = await prepareRecording(db, 'a', 0, choice, signal, active)
  expect(grant).toEqual({ ...choice, revision, group: await group() })
  expect(fetcher).toHaveBeenCalledOnce()
  const headers = new Headers(fetcher.mock.calls[0]?.[1]?.headers)
  expect(JSON.parse(headers.get('x-archive-command')!)).toEqual({ op: 'list' })
  expect(JSON.stringify([...headers])).not.toContain(choice.secret)
  expect(await db.audioInfo.count()).toBe(0)
})
it('rejects replaced consent while fetching the revision', async () => {
  let token = 'first'
  fetcher.mockImplementationOnce(async () => {
    token = 'second'
    return response()
  })
  await expect(prepareRecording(db, 'a', 0, choice, signal, () => token === 'first')).rejects.toMatchObject({
    reason: 'cancelled',
  })
  expect(await db.recordingLinks.count()).toBe(0)
})
it('refuses the same key material or disabled consent before network access', async () => {
  await expect(
    prepareRecording(db, 'a', 0, { ...choice, secret: service.apiKey.replace('g2ac_', 'g2ar_') }, signal, active),
  ).rejects.toMatchObject({ reason: 'decrypt' })
  await expect(prepareRecording(db, 'a', 0, choice, signal, () => false)).rejects.toMatchObject({ reason: 'cancelled' })
  expect(fetcher).not.toHaveBeenCalled()
})
