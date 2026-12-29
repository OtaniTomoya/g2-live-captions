// @vitest-environment happy-dom
import { createHash } from 'node:crypto'
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { caldavCreation } from '../src/caldav-create'
import { reservedTodo } from '../src/caldav-discovery'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { AppDB } from '../src/db'
import { caldavAccount } from '../src/personal-task-account'
import type { ChoiceReview } from '../src/task-choice'
import { reviewChoice } from '../src/task-choice'
import type { TaskRow } from '../src/tasks'
import { account, allowed, body, collection, origin, password, source } from './helpers/caldav'

const remoteUid = (id: string) =>
  createHash('sha256')
    .update('caldav-vtodo:' + id)
    .digest('hex')

afterEach(() => {
  allowed.clear()
  vi.unstubAllGlobals()
})
function setup() {
  allowed.add(origin)
  vi.stubGlobal('origin', 'https://app.example.org')
  const send = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', send)
  const settings = SettingsSchema.parse({
    ...DEFAULT_SETTINGS,
    caldav: { generation: account, origin, apiKey: password },
  })
  const review: ChoiceReview = {
    account,
    service: 'caldav',
    list: 'work',
    generation: crypto.randomUUID(),
    stamp: crypto.randomUUID(),
    pending: undefined,
    links: [],
    unresolved: 0,
  }
  const controller = new AbortController()
  const verify = vi.fn(async () => true)
  return { review, send, controller, verify, settings }
}
function pending() {
  const { settings, review, send, controller, verify } = setup()
  const id = crypto.randomUUID()
  review.pending = id
  const context = { settings, review, signal: controller.signal, active: () => true, verify }
  const value = { title: '確認', due: null, done: false }
  const take = vi.fn(async () => value)
  const created = source.replace('UID:abc', 'UID:' + remoteUid(id))
  return { send, id, take, context, created, value }
}
it('uses the pending UUID, refuses overwrites and reads back before binding', async () => {
  const { send, id, take, context, created, value } = pending()
  send
    .mockResolvedValueOnce(collection())
    .mockResolvedValueOnce(new Response(null, { status: 201 }))
    .mockResolvedValueOnce(collection())
    .mockResolvedValueOnce(body(created))
  expect((await reservedTodo(context, '仕事', id, take)).value).toEqual(value)
  expect(take).toHaveBeenCalledOnce()
  expect(send.mock.calls[1]?.[0]).toBe(origin + '/tasks/work/' + remoteUid(id) + '.ics')
  expect(send.mock.calls[1]?.[1]?.headers).toMatchObject({ 'If-None-Match': '*' })
  expect(send.mock.calls[1]?.[1]?.body).toContain('UID:' + remoteUid(id))
  expect(send.mock.calls[3]?.[0]).toBe(send.mock.calls[1]?.[0])
  expect(send.mock.calls.map((c) => c[1]?.method)).toEqual(['PROPFIND', 'PUT', 'PROPFIND', 'GET'])
})
it.each([200, 204, 301, 403, 409, 412, 500])('no retry or overwrite after %s', async (status) => {
  const { send, id, take, context } = pending()
  send.mockResolvedValueOnce(collection()).mockResolvedValueOnce(new Response(null, { status }))
  await expect(reservedTodo(context, '仕事', id, take)).rejects.toThrow()
  expect(send).toHaveBeenCalledTimes(2)
})
it('recovers without replay after a lost response', async () => {
  const { send, id, take, context, created, value } = pending()
  send.mockResolvedValueOnce(collection()).mockRejectedValueOnce(Error())
  await expect(reservedTodo(context, '仕事', id, take)).rejects.toThrow()
  for (let i = 0; i < 2; i++) send.mockResolvedValueOnce(collection()).mockResolvedValueOnce(body(created))
  const review = await reservedTodo(context, '仕事', id)
  expect((await review.verify()).value).toEqual(value)
  expect(send.mock.calls.map((c) => c[1]?.method)).toEqual(['PROPFIND', 'PUT', 'PROPFIND', 'GET', 'PROPFIND', 'GET'])
  expect(send.mock.calls[5]?.[1]?.headers).toMatchObject({ 'If-Match': '"v1"' })
})
it('refuses a different task under the reserved path', async () => {
  const { send, id, context } = pending()
  send.mockResolvedValueOnce(collection()).mockResolvedValueOnce(body(source))
  await expect(reservedTodo(context, '仕事', id)).rejects.toThrow()
})
it('blocks a renamed target before consuming dispatch', async () => {
  const { send, id, context, take } = pending()
  send.mockResolvedValueOnce(collection())
  await expect(reservedTodo(context, '以前', id, take)).rejects.toThrow()
  expect(take).not.toHaveBeenCalled()
})

const opened: AppDB[] = []
afterEach(async () => {
  for (const db of opened.splice(0)) await db.delete()
})
async function dbSetup() {
  const { send, settings, controller } = setup()
  const db = new AppDB(crypto.randomUUID())
  opened.push(db)
  await caldavAccount.replace(db, null, account, () => true)
  await caldavAccount.select(db, undefined, { account, list: 'work' }, () => true)
  const local: TaskRow = {
    id: crypto.randomUUID(),
    createdAt: Date.now(),
    title: '確認',
    due: null,
    status: 'open',
    category: '家庭',
    urgent: true,
    revision: 1,
  }
  await db.tasks.add(local)
  const context: Parameters<typeof caldavCreation>[1] = {
    settings,
    signal: controller.signal,
    active: () => true,
    verify: async (_, review) => JSON.stringify(review) === JSON.stringify(await reviewChoice(db, account, 'caldav')),
  }
  const fresh = async () => caldavCreation(db, context, (await db.taskSelections.get('caldav'))!, '仕事')
  return { db, send, local, fresh, context }
}
it('persists a reservation before PUT and binds the verified resource', async () => {
  const { db, send, local, fresh } = await dbSetup()
  let raw = ''
  send
    .mockResolvedValueOnce(collection())
    .mockImplementationOnce(async (url, init) => {
      const pending = (await db.taskSelections.get('caldav'))?.pending
      if (!pending) throw Error()
      expect(pending.local).toBe(local.id)
      expect(url).toBe(origin + '/tasks/work/' + remoteUid(pending.id) + '.ics')
      raw = String(init?.body)
      expect(raw).not.toMatch(/家庭|urgent/)
      return new Response(null, { status: 201 })
    })
    .mockResolvedValueOnce(collection())
    .mockImplementationOnce(async () => body(raw))
  await (await fresh()).create(local)
  expect(await db.taskLinks.get(local.id)).toMatchObject({ baseline: { title: '確認', due: null, done: false } })
  expect((await db.taskSelections.get('caldav'))?.pending).toBeUndefined()
})
it('refuses a changed local revision before PUT', async () => {
  const { db, send, local, fresh } = await dbSetup()
  send.mockImplementationOnce(async () => {
    await db.tasks.update(local.id, { revision: 2, title: '変更' })
    return collection()
  })
  await expect((await fresh()).create(local)).rejects.toThrow()
  expect(send).toHaveBeenCalledTimes(1)
  expect(await db.taskLinks.count()).toBe(0)
})
it('keeps pending state after unknown delivery and recovers without another PUT', async () => {
  const { db, send, local, fresh } = await dbSetup()
  send.mockResolvedValueOnce(collection()).mockRejectedValueOnce(Error())
  await expect((await fresh()).create(local)).rejects.toThrow()
  const pending = (await db.taskSelections.get('caldav'))?.pending
  if (!pending) throw Error()
  const raw = String(send.mock.calls[1]?.[1]?.body)
  expect(raw).not.toContain(pending.id)
  for (let i = 0; i < 2; i++) send.mockResolvedValueOnce(collection()).mockResolvedValueOnce(body(raw))
  const recovery = await (await fresh()).recover()
  expect(await db.taskLinks.count()).toBe(0)
  await recovery.apply()
  expect(await db.taskLinks.count()).toBe(1)
  expect(send.mock.calls.filter((c) => c[1]?.method === 'PUT')).toHaveLength(1)
})
it.each(['changed', 'removed', 'private-only'] as const)(
  'leaves the reservation unresolved after %s during reconciliation',
  async (mode) => {
    const { db, send, local, fresh } = await dbSetup()
    send.mockResolvedValueOnce(collection()).mockRejectedValueOnce(Error())
    await expect((await fresh()).create(local)).rejects.toThrow()
    const attempt = (await db.taskSelections.get('caldav'))!.pending!
    const raw = String(send.mock.calls[1]?.[1]?.body)
    for (let i = 0; i < 2; i++) send.mockResolvedValueOnce(collection()).mockResolvedValueOnce(body(raw))
    const recovery = await (await fresh()).recover()
    if (mode === 'removed') await db.tasks.delete(local.id)
    else
      await db.tasks.update(local.id, { revision: 2, ...(mode === 'changed' ? { title: '訂正' } : { urgent: false }) })
    await expect(recovery.apply()).rejects.toThrow()
    expect(await db.taskLinks.count()).toBe(0)
    expect((await db.taskSelections.get('caldav'))?.pending).toEqual(attempt)
    const before = await db.tasks.toArray()
    const calls = send.mock.calls.length
    await (await fresh()).abandon()
    expect(send).toHaveBeenCalledTimes(calls)
    expect(await db.tasks.toArray()).toEqual(before)
    expect((await db.taskSelections.get('caldav'))?.pending).toBeUndefined()
    expect(send.mock.calls.filter((c) => c[1]?.method === 'PUT')).toHaveLength(1)
  },
)
it('refuses a changed server ETag when confirming recovery', async () => {
  const { db, send, local, fresh } = await dbSetup()
  send.mockResolvedValueOnce(collection()).mockRejectedValueOnce(Error())
  await expect((await fresh()).create(local)).rejects.toThrow()
  const raw = String(send.mock.calls[1]?.[1]?.body)
  send
    .mockResolvedValueOnce(collection())
    .mockResolvedValueOnce(body(raw))
    .mockResolvedValueOnce(collection())
    .mockResolvedValueOnce(body(raw, '"other"'))
  const recovery = await (await fresh()).recover()
  await expect(recovery.apply()).rejects.toThrow()
  expect(await db.taskLinks.count()).toBe(0)
  expect((await db.taskSelections.get('caldav'))?.pending).toBeDefined()
})
it('serializes concurrent approvals even when both start from the same local revision', async () => {
  const { db, send, local, fresh } = await dbSetup()
  send.mockResolvedValueOnce(collection()).mockRejectedValueOnce(Error())
  const action = await fresh()
  await Promise.allSettled([action.create(local), action.create(local)])
  expect(send.mock.calls.filter((c) => c[1]?.method === 'PUT')).toHaveLength(1)
  expect((await db.taskSelections.get('caldav'))?.pending).toBeDefined()
})
it('rechecks persisted permission after preparing the PUT body', async () => {
  const { send, context, id, value } = pending()
  send.mockResolvedValueOnce(collection())
  const prepare = async () => {
    context.verify.mockResolvedValue(false)
    return value
  }
  await expect(reservedTodo(context, '仕事', id, prepare)).rejects.toThrow()
  expect(send).toHaveBeenCalledTimes(1)
})
it('does not accept a stale PUT receipt even if the content still matches', async () => {
  const { send, id, take, context, created } = pending()
  send
    .mockResolvedValueOnce(collection())
    .mockResolvedValueOnce(new Response(null, { status: 201, headers: { ETag: '"old"' } }))
    .mockResolvedValueOnce(collection())
    .mockResolvedValueOnce(body(created))
  await expect(reservedTodo(context, '仕事', id, take)).rejects.toThrow()
  expect(send.mock.calls[3]?.[1]?.headers).toMatchObject({ 'If-Match': '"old"' })
})
it('rejects a local edit during the final permission read', async () => {
  const { db, send, local, fresh, context } = await dbSetup()
  send.mockResolvedValueOnce(collection())
  const original = context.verify
  let checks = 0
  context.verify = async (settings, review) => {
    const ok = await original(settings, review)
    if (send.mock.calls.length === 1 && ++checks === 3) await db.tasks.update(local.id, { revision: 2, title: '変更' })
    return ok
  }
  await expect((await fresh()).create(local)).rejects.toThrow()
  expect(checks).toBe(3)
  expect(send).toHaveBeenCalledTimes(1)
})
it('reopens a committed reservation in a new DB instance and never replays PUT', async () => {
  const { db, send, local, fresh, context } = await dbSetup()
  send.mockResolvedValueOnce(collection()).mockRejectedValueOnce(Error())
  await expect((await fresh()).create(local)).rejects.toThrow()
  const raw = String(send.mock.calls[1]?.[1]?.body)
  db.close()
  opened.splice(opened.indexOf(db), 1)
  const restarted = new AppDB(db.name)
  opened.push(restarted)
  const selection = (await restarted.taskSelections.get('caldav'))!
  expect(selection.pending?.local).toBe(local.id)
  expect(raw).toContain('UID:' + remoteUid(selection.pending!.id))
  expect(raw).not.toContain(selection.pending!.id)
  const action = caldavCreation(
    restarted,
    {
      ...context,
      signal: new AbortController().signal,
      verify: async (_, review) =>
        JSON.stringify(review) === JSON.stringify(await reviewChoice(restarted, account, 'caldav')),
    },
    selection,
    '仕事',
  )
  for (let i = 0; i < 2; i++) send.mockResolvedValueOnce(collection()).mockResolvedValueOnce(body(raw))
  const prompt = await action.recover()
  expect(await restarted.taskLinks.count()).toBe(0)
  await prompt.apply()
  expect(await restarted.taskLinks.get(local.id)).toMatchObject({ baseline: { title: '確認', due: null, done: false } })
  expect((await restarted.taskSelections.get('caldav'))?.pending).toBeUndefined()
  expect(send.mock.calls.map((c) => c[1]?.method)).toEqual(['PROPFIND', 'PUT', 'PROPFIND', 'GET', 'PROPFIND', 'GET'])
})
