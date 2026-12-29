// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { createHash } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { changeLinkedTodo } from '../src/caldav-discovery'
import { linkedCalDAV } from '../src/caldav-linked'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { AppDB } from '../src/db'
import { caldavAccount } from '../src/personal-task-account'
import type { ChoiceReview } from '../src/task-choice'
import { reviewChoice } from '../src/task-choice'
import type { TaskRow } from '../src/tasks'
import { account, allowed, body, collection, entry, origin, password, source, xml } from './helpers/caldav'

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
const hash = (v: string) => createHash('sha256').update(v).digest('hex')
const remote = hash(JSON.stringify(['work', 'a.ics', 'abc']))
const version = hash('"v1"')
const observed = { remote, version, value: { title: '確認', due: null, done: false } }
it.each([
  'ok',
  'complete',
  'reopen',
  'delete',
  'missing',
  'moved',
  'uid',
  'version',
  'stale',
  'denied',
  'accepted',
  'lost',
  'changed',
  'wrong-tag',
  'same-tag',
  'duplicate',
  'delete-lost',
  'delete-404',
  'delete-202',
  'delete-rename',
])('conditional changes %s', async (mode) => {
  const { settings, review, send, controller, verify } = setup()
  const initial = mode === 'reopen' ? source.replace('SUMMARY:確認', 'SUMMARY:確認\r\nSTATUS:COMPLETED') : source
  const value = { ...observed.value, done: mode === 'reopen' }
  const ctx = { settings, review, active: () => true, signal: controller.signal, verify }
  const deleting = mode.startsWith('delete')
  const patch = { title: '修正', done: mode === 'complete' }
  const take = vi.fn(async () =>
    deleting ? { kind: 'delete' as const, remote, version } : { kind: 'update' as const, remote, version, patch },
  )
  let raw = ''
  const row = entry(mode === 'moved' ? 'b' : 'a', initial)
  send
    .mockResolvedValueOnce(collection())
    .mockResolvedValueOnce(xml(mode === 'missing' ? '' : mode === 'duplicate' ? row + entry('c', initial) : row))
    .mockResolvedValueOnce(collection())
    .mockResolvedValueOnce(
      body(mode === 'uid' ? initial.replace('UID:abc', 'UID:xyz') : initial, mode === 'version' ? '"v2"' : '"v1"'),
    )
    .mockResolvedValueOnce(
      mode === 'delete-rename'
        ? new Response((await collection().text()).replace('仕事', '変更'), {
            status: 207,
            headers: { 'Content-Type': 'application/xml' },
          })
        : collection(),
    )
    .mockImplementationOnce(async (_, init) => {
      raw = String(init?.body)
      if (mode.endsWith('lost')) throw Error()
      return new Response(null, {
        status:
          mode === 'stale'
            ? 412
            : mode === 'denied'
              ? 403
              : mode === 'accepted' || mode === 'delete-202'
                ? 202
                : mode === 'delete-404'
                  ? 404
                  : 204,
        headers: mode === 'wrong-tag' ? { ETag: '"v3"' } : {},
      })
    })
    .mockResolvedValueOnce(collection())
    .mockImplementationOnce(async () => body(mode === 'changed' ? initial : raw, mode === 'same-tag' ? '"v1"' : '"v2"'))
  const dispatch = vi.fn()
  const result = changeLinkedTodo(ctx, '仕事', { ...observed, value }, take, dispatch)
  if (mode === 'delete') await expect(result).resolves.toEqual({ remote, deleted: true })
  else if (['ok', 'complete', 'reopen'].includes(mode)) {
    await expect(result).resolves.toEqual({ remote, version: hash('"v2"'), value: { ...value, ...patch } })
    expect(raw).toContain('DESCRIPTION:非表示')
    expect(raw).toContain('UID:abc')
  } else await expect(result).rejects.toThrow()
  const writes = send.mock.calls.filter((c) => ['PUT', 'DELETE'].includes(c[1]?.method ?? ''))
  expect(dispatch).toHaveBeenCalledTimes(writes.length)
  if (['missing', 'moved', 'uid', 'version', 'duplicate', 'delete-rename'].includes(mode)) {
    expect(writes).toHaveLength(0)
    expect(take).not.toHaveBeenCalled()
  } else {
    expect(writes).toHaveLength(1)
    expect(writes[0]?.[1]?.headers).toMatchObject({ 'If-Match': '"v1"' })
    expect(writes[0]?.[1]?.method).toBe(deleting ? 'DELETE' : 'PUT')
    if (deleting) expect(writes[0]?.[1]?.body).toBeUndefined()
  }
})
it.each([
  'merge',
  'deleteDuringEdit',
  'deleteDuringPrivacy',
  'deleteDuringAbort',
  'editDuringEdit',
  'editDuringAbort',
  'edit',
  'complete',
  'delete',
  'changed',
  'conflict',
  'renamed',
  'lost',
  'deleted404',
  'abandon',
])('linked task %s', async (mode) => {
  const { settings, send, controller } = setup()
  const db = new AppDB(crypto.randomUUID())
  try {
    await caldavAccount.replace(db, null, account, () => true)
    await caldavAccount.select(db, undefined, { account, list: 'work' }, () => true)
    const target = (await db.taskSelections.get('caldav'))!
    const deleting = mode.startsWith('delet')
    const row: TaskRow = {
      id: crypto.randomUUID(),
      title: deleting || mode === 'complete' ? '確認' : '変更',
      revision: deleting ? 1 : 2,
      due: null,
      urgent: true,
      category: '家庭',
      createdAt: Date.now(),
      status: mode === 'complete' ? 'done' : 'open',
    }
    await db.tasks.add(row)
    await db.taskLinks.add({
      generation: target.generation,
      local: row.id,
      remote,
      version,
      baseline: observed.value,
      revision: 1,
      stamp: crypto.randomUUID(),
    })
    const fresh = () =>
      linkedCalDAV(
        db,
        {
          settings,
          signal: controller.signal,
          active: () => true,
          verify: async (_, review) =>
            JSON.stringify(review) === JSON.stringify(await reviewChoice(db, account, 'caldav')),
        },
        target,
        row.id,
      )
    const raw =
      mode === 'conflict'
        ? source.replace('SUMMARY:確認', 'SUMMARY:他')
        : mode === 'merge'
          ? source.replace('SUMMARY:確認', 'SUMMARY:確認\r\nDUE;VALUE=DATE:20280229')
          : source
    send
      .mockResolvedValueOnce(collection())
      .mockResolvedValueOnce(collection())
      .mockResolvedValueOnce(xml(entry('a', raw)))
    const action = await (await fresh()).load()
    if (action.kind === 'recover') throw Error()
    if (mode === 'conflict') {
      expect(action.apply).toBeUndefined()
      return
    }
    if (mode === 'changed') await db.tasks.update(row.id, { revision: 3 })
    let sent = ''
    if (mode === 'merge') {
      expect(action.kind).toBe('updateBoth')
      expect(action.update).toEqual({ title: '変更', due: '2028-02-29', done: false })
      expect((await db.tasks.get(row.id))?.due).toBeNull()
    }
    send
      .mockResolvedValueOnce(collection(mode === 'renamed' ? 'VEVENT' : 'VTODO'))
      .mockResolvedValueOnce(xml(entry('a', raw)))
      .mockResolvedValueOnce(collection())
      .mockResolvedValueOnce(body(raw))
      .mockResolvedValueOnce(collection())
      .mockImplementationOnce(async (_, init) => {
        sent = String(init?.body)
        if (mode.endsWith('DuringEdit'))
          await db.tasks.update(row.id, { revision: row.revision + 1, title: '後の変更' })
        if (mode.endsWith('DuringPrivacy')) await db.deletion.put({ scope: 'privacy', id: crypto.randomUUID() })
        if (mode.endsWith('DuringAbort')) controller.abort()
        if (mode === 'lost' || mode === 'abandon') throw Error()
        return new Response(null, { status: mode === 'deleted404' ? 404 : 204 })
      })
    if (!deleting && mode !== 'lost' && mode !== 'abandon')
      send.mockResolvedValueOnce(collection()).mockImplementationOnce(async () => body(sent, '"v2"'))
    const apply = deleting ? action.remove : action.apply
    if (!apply) throw Error()
    if (mode.includes('During')) {
      await expect(apply()).rejects.toThrow()
      const current = await db.tasks.get(row.id)
      expect(current?.title).toBe(mode.endsWith('Edit') ? '後の変更' : row.title)
      const link = await db.taskLinks.get(row.id)
      expect(link?.write?.result).toEqual(deleting ? 'deleted' : { title: row.title, due: null, done: false })
      expect(link?.baseline).toEqual(observed.value)
      expect(send.mock.calls.filter((c) => ['PUT', 'DELETE'].includes(c[1]?.method ?? ''))).toHaveLength(1)
      return
    }
    if (['changed', 'renamed', 'lost', 'deleted404', 'abandon'].includes(mode)) {
      await expect(apply()).rejects.toThrow()
      const link = await db.taskLinks.get(row.id)
      expect(!!link?.write).toBe(['lost', 'deleted404', 'abandon'].includes(mode))
      expect(await db.tasks.count()).toBe(1)
      if (mode === 'lost') {
        send
          .mockResolvedValueOnce(collection())
          .mockResolvedValueOnce(collection())
          .mockResolvedValueOnce(xml(entry('a', sent)))
        await expect((await fresh()).load()).rejects.toThrow()
        expect((await db.taskLinks.get(row.id))?.write).toBeDefined()
        send
          .mockResolvedValueOnce(collection())
          .mockResolvedValueOnce(collection())
          .mockResolvedValueOnce(xml(entry('a', sent).replace('"v1"', '"v2"')))
          .mockResolvedValueOnce(collection())
          .mockResolvedValueOnce(collection())
          .mockResolvedValueOnce(body(sent, '"v2"'))
        const retry = await (await fresh()).load()
        if (retry.kind !== 'recover') throw Error()
        await retry.apply()
        expect((await db.taskLinks.get(row.id))?.write).toBeUndefined()
        expect(send.mock.calls.filter((c) => c[1]?.method === 'PUT')).toHaveLength(1)
      }
      if (mode === 'abandon') {
        await (await fresh()).abandon?.()
        expect((await db.taskLinks.get(row.id))?.write).toBeUndefined()
      }
    } else {
      await apply()
      expect(await db.tasks.count()).toBe(deleting ? 0 : 1)
      if (mode === 'merge') {
        expect(await db.tasks.get(row.id)).toMatchObject({
          title: '変更',
          due: '2028-02-29',
          urgent: true,
          category: '家庭',
        })
        expect(sent).toContain('DUE;VALUE=DATE:20280229')
        expect(sent).not.toContain('家庭')
      }
      if (!deleting)
        expect(await db.taskLinks.get(row.id)).toMatchObject({
          version: hash('"v2"'),
          baseline: { title: row.title, done: mode === 'complete' },
        })
    }
  } finally {
    await db.delete()
  }
})
