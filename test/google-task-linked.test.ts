import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, newResetId, SettingsSchema } from '../src/config'
import { AppDB } from '../src/db'
import { replaceGoogleTaskAccount, selectGoogleTaskList } from '../src/google-task-account'
import type { Selection } from '../src/task-links'
import { TaskExpired } from '../src/tasks'

const account = newResetId()
const settings = SettingsSchema.parse({
  ...DEFAULT_SETTINGS,
  googleTasks: {
    generation: account,
    origin: 'https://tasks.invalid',
    envelope: 'A'.repeat(16) + '.' + 'b'.repeat(32),
  },
})
let db: AppDB
let selected: Selection
let live: boolean
const active = () => live
const target = { account, list: 'inbox' }
const token = 'synthetic-access'
const task = { kind: 'tasks#task', id: 'one', etag: '"version"', title: '本を返す', status: 'needsAction' }
const send = vi.fn<typeof fetch>()

import { googleTaskObservation } from '../src/google-task-observation'

const local = {
  id: 'private-id',
  revision: 1,
  status: 'done' as const,
  title: task.title,
  category: '仕事' as const,
  urgent: true,
  due: '2028-02-29',
  createdAt: 1,
}
const result = { ...task, status: 'completed', deadline: { date: { year: 2028, month: 2, day: 29 } } }
const source = { account, settings, token, current: active, signal: new AbortController().signal }
beforeEach(async () => {
  vi.stubGlobal('fetch', send.mockReset())
  live = true
  db = new AppDB(crypto.randomUUID())
  await replaceGoogleTaskAccount(db, null, account, active)
  selected = (await selectGoogleTaskList(db, undefined, target, active))!
  await db.tasks.add(local)
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await db.delete()
})

import { abandonGoogleWrite, googleLinked } from '../src/google-task-linked'
import type { SharedTask } from '../src/task-sync'

const page = { kind: 'tasks#tasks', items: [{ id: 'one' }] }
const rejectAccess = vi.fn()
function client() {
  return googleLinked({ source, db, verify: async () => true, rejectAccess }, selected)
}
async function review(deleting = false) {
  const baseline: SharedTask = { title: task.title, done: true, due: local.due }
  const item = await googleTaskObservation(result, settings, token)
  if (!item) throw Error()
  const stamp = crypto.randomUUID()
  await db.taskLinks.add({
    generation: selected.generation,
    stamp,
    local: local.id,
    version: item.version,
    remote: task.id,
    baseline,
    revision: 1,
  })
  const expected = deleting ? local : { ...local, title: '新しい題名', revision: 2 }
  await db.tasks.put(expected)
  return {
    selection: selected,
    stamp,
    expected,
    version: item.version,
    remote: task.id,
    value: baseline,
    approved: deleting ? ('deleted' as const) : { ...baseline, title: expected.title },
  }
}
const updated = { ...result, title: '新しい題名', etag: '"new"' }
it('sends one conditional patch and confirms against a new read', async () => {
  const approval = await review()
  send
    .mockResolvedValueOnce(Response.json(result))
    .mockResolvedValueOnce(Response.json(updated))
    .mockResolvedValueOnce(Response.json(updated))
  await client().apply(approval)
  expect(send.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'PATCH', 'GET'])
  expect(JSON.parse(String(send.mock.calls[1]?.[1]?.body))).toEqual({ title: updated.title })
  expect(await db.taskLinks.get(local.id)).toMatchObject({ baseline: { title: updated.title }, revision: 2 })
  expect((await db.taskLinks.get(local.id))?.write).toBeUndefined()
})
it('never applies a stale approval after the task changed', async () => {
  const approval = await review()
  send.mockResolvedValueOnce(Response.json(updated))
  await expect(client().apply(approval)).rejects.toThrow(TaskExpired)
  expect(send).toHaveBeenCalledOnce()
  expect((await db.taskLinks.get(local.id))?.write).toBeUndefined()
})
it('removes both copies only on acknowledged delete', async () => {
  const approval = await review(true)
  send
    .mockResolvedValueOnce(Response.json(page))
    .mockResolvedValueOnce(Response.json(result))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  await client().apply(approval)
  expect(await db.tasks.count()).toBe(0)
  expect(await db.taskLinks.count()).toBe(0)
})
it.each(['lost', 'access', 'conflict'])(
  'retains unresolved changes for %s and can verify without replay',
  async (reason) => {
    const approval = await review()
    send
      .mockResolvedValueOnce(Response.json(result))
      .mockResolvedValueOnce(new Response(null, { status: reason === 'lost' ? 500 : reason === 'access' ? 401 : 412 }))
    await expect(client().apply(approval)).rejects.toThrow(TaskExpired)
    const link = await db.taskLinks.get(local.id)
    if (reason === 'access') expect(rejectAccess).toHaveBeenCalled()
    if (!link?.write) throw Error()
    send.mockResolvedValueOnce(Response.json(updated))
    await client().reconcile(local.id, link.write.id)
    expect((await db.taskLinks.get(local.id))?.write).toBeUndefined()
    expect(send).toHaveBeenCalledTimes(3)
  },
)
it.each([true, false])('keeps edits made during a write (delete %s)', async (deleting) => {
  const approval = await review(deleting)
  if (deleting) send.mockResolvedValueOnce(Response.json(page))
  send
    .mockResolvedValueOnce(Response.json(result))
    .mockImplementationOnce(async () => {
      await db.tasks.update(local.id, { title: '後から編集', revision: 3 })
      return deleting ? new Response(null, { status: 204 }) : Response.json(updated)
    })
    .mockResolvedValueOnce(Response.json(updated))
  await expect(client().apply(approval)).rejects.toThrow(TaskExpired)
  const link = await db.taskLinks.get(local.id)
  if (!link?.write) throw Error()
  expect((await db.tasks.get(local.id))?.title).toBe('後から編集')
  send.mockClear()
  await abandonGoogleWrite({ db, settings, active }, selected, local.id, link.write.id)
  expect(send).not.toHaveBeenCalled()
  expect((await db.taskLinks.get(local.id))?.write).toBeUndefined()
})
it('requires an explicit tombstone instead of 404 on recovery', async () => {
  const approval = await review(true)
  send
    .mockResolvedValueOnce(Response.json(page))
    .mockResolvedValueOnce(Response.json(result))
    .mockRejectedValueOnce(Error())
  await expect(client().apply(approval)).rejects.toThrow()
  const link = await db.taskLinks.get(local.id)
  if (!link?.write) throw Error()
  send.mockResolvedValueOnce(new Response(null, { status: 404 }))
  await expect(client().reconcile(local.id, link.write.id)).rejects.toThrow()
  expect(await db.tasks.count()).toBe(1)
  send.mockResolvedValueOnce(Response.json({ ...result, deleted: true }))
  await client().reconcile(local.id, link.write.id)
  expect(await db.tasks.count()).toBe(0)
})
it('applies a three-way merge while sending only changed remote fields', async () => {
  const approval = await review()
  const external = { ...result, etag: '"updated-date"', deadline: { date: { year: 2029, month: 1, day: 1 } } }
  const item = await googleTaskObservation(external, settings, token)
  if (!item || item.value === 'deleted') throw Error()
  const merged = { ...external, title: updated.title, etag: '"merged"' }
  send
    .mockResolvedValueOnce(Response.json(external))
    .mockResolvedValueOnce(Response.json(merged))
    .mockResolvedValueOnce(Response.json(merged))
  await client().apply({
    ...approval,
    version: item.version,
    value: item.value,
    approved: { ...item.value, title: updated.title },
  })
  expect(JSON.parse(String(send.mock.calls[1]?.[1]?.body))).toEqual({ title: updated.title })
  expect(await db.tasks.get(local.id)).toMatchObject({
    due: '2029-01-01',
    title: updated.title,
    category: '仕事',
    urgent: true,
  })
})
it('does not dispatch after losing foreground during the version read', async () => {
  const approval = await review()
  send.mockImplementationOnce(async () => {
    live = false
    return Response.json(result)
  })
  await expect(client().apply(approval)).rejects.toThrow(TaskExpired)
  expect(send).toHaveBeenCalledOnce()
  expect((await db.taskLinks.get(local.id))?.write).toBeUndefined()
})
it('stops before a second write when the selection was replaced', async () => {
  const approval = await review()
  send.mockImplementationOnce(async () => {
    await selectGoogleTaskList(db, selected.generation, { account, list: 'newList' }, active)
    return Response.json(result)
  })
  await expect(client().apply(approval)).rejects.toThrow(TaskExpired)
  expect(send).toHaveBeenCalledOnce()
})
it.each([true, false])('stops all reads during child checks after disconnect (next page %s)', async (more) => {
  const approval = await review(true)
  send.mockImplementationOnce(async () => {
    await replaceGoogleTaskAccount(db, account, null, active)
    return Response.json({ ...page, ...(more && { nextPageToken: 'more' }) })
  })
  await expect(client().apply(approval)).rejects.toThrow(TaskExpired)
  expect(send).toHaveBeenCalledOnce()
  expect(await db.tasks.count()).toBe(1)
})
it('does not accept an unrelated 200 body as proof of deletion', async () => {
  const approval = await review(true)
  send
    .mockResolvedValueOnce(Response.json(page))
    .mockResolvedValueOnce(Response.json(result))
    .mockResolvedValueOnce(Response.json({ error: 'unexpected' }))
  await expect(client().apply(approval)).rejects.toThrow(TaskExpired)
  expect(await db.tasks.count()).toBe(1)
  expect((await db.taskLinks.get(local.id))?.write).toBeDefined()
})
it('leaves local data alone after disconnect while a delete is in flight', async () => {
  const approval = await review(true)
  send
    .mockResolvedValueOnce(Response.json(page))
    .mockResolvedValueOnce(Response.json(result))
    .mockImplementationOnce(async () => {
      await replaceGoogleTaskAccount(db, account, null, active)
      return new Response(null, { status: 204 })
    })
  await expect(client().apply(approval)).rejects.toThrow(TaskExpired)
  expect(await db.tasks.count()).toBe(1)
  expect(await db.taskLinks.count()).toBe(0)
})
it.each([true, false])('recovers from persisted state after reopening IndexedDB (delete %s)', async (deleting) => {
  const approval = await review(deleting)
  if (deleting) send.mockResolvedValueOnce(Response.json(page))
  send.mockResolvedValueOnce(Response.json(result)).mockRejectedValueOnce(Error('interrupted'))
  await expect(client().apply(approval)).rejects.toThrow(TaskExpired)
  const name = db.name
  db.close()
  send.mockClear()
  db = new AppDB(name)
  const target = await db.taskSelections.get('google')
  const link = await db.taskLinks.get(local.id)
  if (!target || !link?.write) throw Error()
  expect(link.write.result).toEqual(approval.approved)
  expect(send).not.toHaveBeenCalled()
  const reopened = googleLinked(
    { db, source: { ...source, signal: new AbortController().signal }, verify: async () => true, rejectAccess },
    target,
  )
  send.mockResolvedValueOnce(Response.json(deleting ? { ...result, deleted: true } : updated))
  await reopened.reconcile(link.local, link.write.id)
  expect(send.mock.calls.map(([, init]) => init?.method)).toEqual(['GET'])
  expect((await db.taskLinks.get(local.id))?.write).toBeUndefined()
  if (deleting) expect(await db.tasks.get(local.id)).toBeUndefined()
  else expect((await db.taskLinks.get(local.id))?.baseline.title).toBe(updated.title)
})
it.each(['complete', 'reopen', 'clear', 'set'])('only writes the intended shared change for %s', async (mode) => {
  const approval = await review()
  const statusChange = mode === 'complete' || mode === 'reopen'
  const before = { ...result, status: mode === 'complete' ? 'needsAction' : 'completed', due: '2028-01-10T00:00:00Z' }
  const after = {
    ...before,
    etag: '"changed"',
    status: mode === 'reopen' ? 'needsAction' : 'completed',
    deadline:
      mode === 'clear' ? undefined : mode === 'set' ? { date: { year: 2029, month: 1, day: 2 } } : result.deadline,
  }
  const prior = await googleTaskObservation(before, settings, token)
  const next = await googleTaskObservation(after, settings, token)
  if (!prior || !next || prior.value === 'deleted' || next.value === 'deleted') throw Error()
  await db.taskLinks.update(local.id, { baseline: prior.value, version: prior.version })
  const expected = {
    ...local,
    revision: 2,
    status: next.value.done ? ('done' as const) : ('open' as const),
    due: next.value.due,
  }
  await db.tasks.put(expected)
  if (statusChange) send.mockResolvedValueOnce(Response.json(page))
  send
    .mockResolvedValueOnce(Response.json(before))
    .mockResolvedValueOnce(Response.json(after))
    .mockResolvedValueOnce(Response.json(after))
  await client().apply({ ...approval, version: prior.version, expected, value: prior.value, approved: next.value })
  const patches = send.mock.calls.filter(([, init]) => init?.method === 'PATCH')
  expect(patches).toHaveLength(1)
  expect(JSON.parse(String(patches[0]?.[1]?.body))).toEqual(
    statusChange ? { status: after.status } : { deadline: after.deadline ?? null },
  )
  expect((await db.taskLinks.get(local.id))?.baseline).toEqual(next.value)
  expect(await db.tasks.get(local.id)).toEqual(expected)
})
it('leaves the attempt unresolved when the server silently ignores a requested change', async () => {
  const approval = await review()
  send
    .mockResolvedValueOnce(Response.json(result))
    .mockResolvedValueOnce(Response.json(result))
    .mockResolvedValueOnce(Response.json(result))
  await expect(client().apply(approval)).rejects.toThrow(TaskExpired)
  expect((await db.taskLinks.get(local.id))?.write?.result).toEqual(approval.approved)
  expect(await db.tasks.get(local.id)).toEqual(approval.expected)
})
