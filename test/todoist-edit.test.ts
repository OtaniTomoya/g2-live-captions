import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { AppDB } from '../src/db'

const account = crypto.randomUUID()
const token = 'a'.repeat(40)
const settings = SettingsSchema.parse({ ...DEFAULT_SETTINGS, todoist: { generation: account, apiKey: token } })
const selection = {
  service: 'todoist' as const,
  account,
  list: 'work',
  generation: crypto.randomUUID(),
  importStamp: crypto.randomUUID(),
}
const project = {
  id: 'work',
  name: '仕事',
  is_shared: false,
  inbox_project: false,
  is_archived: false,
  is_deleted: false,
  is_frozen: false,
  access: null,
  role: 'READ_WRITE',
}
const baseline = { title: '返却', due: null, done: false }
const row = {
  id: 'local',
  revision: 1,
  status: 'open' as const,
  title: baseline.title,
  category: '仕事' as const,
  urgent: false,
  due: null,
  createdAt: 1,
}
const link = {
  local: row.id,
  revision: 1,
  baseline,
  remote: 'one',
  generation: selection.generation,
  stamp: crypto.randomUUID(),
  version: 't1704067200000_' + 'a'.repeat(64),
}
const send = vi.fn<typeof fetch>()
let db: AppDB
beforeEach(async () => {
  db = new AppDB(crypto.randomUUID())
  await db.taskSelections.add(selection)
  await db.todoistEpoch.put({ id: 'current', revision: account })
  await db.tasks.add(row)
  await db.taskLinks.add(link)
  vi.stubGlobal('fetch', send.mockReset())
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await db.delete()
})

import { todoistEdit } from '../src/todoist-edit'
import { todoistObservation } from '../src/todoist-observation'

const original = {
  id: 'one',
  content: '返却',
  project_id: 'work',
  parent_id: null,
  section_id: null,
  due: { is_recurring: false, date: '2025-01-01' },
  deadline: null,
  checked: false,
  completed_at: null,
  responsible_uid: null,
  is_deleted: false,
  updated_at: '2024-01-01T00:00:00Z',
}
it.each([
  'title',
  'deadline',
  'both',
  'clear',
  'concurrent',
  'changed',
  'moved',
  'decline',
  'done',
  'mention',
  'heading',
  'limit',
  'long',
  'yearZero',
  'invisibleToken',
  'failed',
  'abandon',
  'recovery',
  'uncertain',
  'background',
  'revoked',
  'local',
  'rename',
  'afterPost',
  'movedAfterPost',
  'dueAfterPost',
  'editedBeforePost',
])('limits each edit to approved fields %s', async (reason) => {
  const controller = new AbortController()
  const source = {
    account,
    token,
    settings,
    signal: controller.signal,
    current: () => true,
    verifyTodoist: async () => true,
  }
  const { apply, reconcile, abandon } = todoistEdit(db, source, selection)
  const old = reason === 'clear' ? { ...original, deadline: { date: '2025-02-02' } } : original
  const item = await todoistObservation(old, 'work', settings)
  if (!item) throw Error()
  const title =
    reason === 'limit'
      ? 'あ'.repeat(1024)
      : reason === 'long'
        ? 'あ'.repeat(1025)
        : reason === 'invisibleToken'
          ? token.split('').join(' ')
          : reason === 'mention'
            ? '@担当'
            : reason === 'heading'
              ? '* 見出し'
              : ['clear', 'deadline'].includes(reason)
                ? '返却'
                : '返す'
  const due = reason === 'yearZero' ? '0000-01-02' : ['both', 'deadline'].includes(reason) ? '2025-03-03' : null
  const expected = {
    ...row,
    revision: 2,
    title,
    due,
    status: reason === 'done' ? ('done' as const) : ('open' as const),
  }
  await db.tasks.put(expected)
  await db.taskLinks.update('local', { version: item.version, baseline: item.value })
  const approved = { title, due, done: reason === 'done' }
  const input = { expected, approved, item, exclusive: reason !== 'decline', title: project.name, stamp: link.stamp }
  const result = {
    ...original,
    content: title,
    deadline: due ? { date: due } : null,
    updated_at: '2024-01-02T00:00:00Z',
  }
  let remote: typeof result & { description?: string } =
    reason === 'changed'
      ? { ...old, description: '非公開' }
      : reason === 'moved'
        ? { ...old, project_id: 'other' }
        : old
  const posts: string[] = []
  send.mockImplementation(async (url, opts) => {
    if (opts?.method === 'POST') {
      posts.push(String(opts.body))
      remote =
        reason === 'afterPost'
          ? { ...result, content: '他の変更' }
          : reason === 'movedAfterPost'
            ? { ...result, project_id: 'other' }
            : reason === 'dueAfterPost'
              ? { ...result, deadline: { date: '2030-02-03' } }
              : result
      if (reason === 'background') controller.abort()
      if (reason === 'local') await db.tasks.update(row.id, { revision: 3, urgent: true })
      if (['failed', 'abandon', 'recovery'].includes(reason)) return new Response(null, { status: 500 })
      return Response.json(reason === 'uncertain' ? old : result)
    }
    if (String(url).includes('/projects/'))
      return Response.json(reason === 'rename' ? { ...project, name: '改名' } : project)
    if (reason === 'editedBeforePost') await db.tasks.update(row.id, { revision: 3, urgent: true })
    return Response.json({ results: [remote], next_cursor: null })
  })
  if (reason === 'revoked') await db.todoistEpoch.put({ id: 'current', revision: null })
  if (reason === 'concurrent') await db.tasks.update(row.id, { revision: 3 })
  const success = ['limit', 'title', 'deadline', 'both', 'clear'].includes(reason)
  if (success) await apply(input)
  else await expect(apply(input)).rejects.toBeDefined()
  const sent =
    success ||
    [
      'failed',
      'abandon',
      'recovery',
      'uncertain',
      'local',
      'background',
      'afterPost',
      'movedAfterPost',
      'dueAfterPost',
    ].includes(reason)
  expect(posts).toHaveLength(sent ? 1 : 0)
  if (sent) {
    expect(JSON.parse(posts[0]!)).toEqual({
      ...(title !== item.value.title && { content: title }),
      ...(due !== item.value.due && { deadline_date: due }),
    })
    expect(send.mock.calls.filter(([, init]) => init?.method === 'POST')[0]![0]).toBe(
      'https://api.todoist.com/api/v1/tasks/one',
    )
  }
  const bound = await db.taskLinks.get('local')
  if (!sent) expect(bound?.write).toBeUndefined()
  if (success) {
    expect(bound?.baseline).toEqual(approved)
    expect(bound?.write).toBeUndefined()
  } else if (sent) {
    expect(bound?.write).toBeDefined()
    if (reason === 'abandon') await abandon('local', bound!.write!.id)
    if (reason === 'recovery') await reconcile('local', bound!.write!.id)
    if (reason === 'abandon' || reason === 'recovery') {
      const resolved = await db.taskLinks.get('local')
      expect(resolved?.write).toBeUndefined()
      expect(resolved?.baseline).toEqual(reason === 'abandon' ? item.value : approved)
      expect(posts).toHaveLength(1)
    }
  }
})
it.each(['title', 'deadline', 'reopened', 'changedTime', 'staleResponse', 'reopenRequested', 'reconcile'])(
  'preserves completed tasks on %s',
  async (reason) => {
    const { apply, reconcile } = todoistEdit(
      db,
      {
        account,
        token,
        settings,
        signal: new AbortController().signal,
        current: () => true,
        verifyTodoist: async () => true,
      },
      selection,
    )
    const completed_at = '2024-02-01T00:00:00.321123Z'
    const old = { ...original, completed_at, checked: true, updated_at: '2024-02-02T00:00:00Z' }
    const item = await todoistObservation(old, 'work', settings, {
      since: '2024-02-01T00:00:00.000Z',
      until: '2024-02-02T00:00:00.000Z',
    })
    if (!item) throw Error()
    const title = reason === 'deadline' ? original.content : '返却済'
    const due = reason === 'deadline' ? '2024-02-03' : null
    const expected = {
      ...row,
      title,
      due,
      status: reason === 'reopenRequested' ? ('open' as const) : ('done' as const),
      revision: 2,
    }
    await db.tasks.put(expected)
    await db.taskLinks.update(row.id, { version: item.version, baseline: item.value })
    const result = { ...old, content: title, deadline: due ? { date: due } : null, updated_at: '2024-02-03T00:00:00Z' }
    const posts: string[] = []
    send.mockImplementation(async (url, init) => {
      if (init?.method === 'POST') {
        posts.push(String(init.body))
        if (reason === 'reconcile') return new Response(null, { status: 500 })
        return Response.json(
          reason === 'staleResponse' ? { ...result, completed_at: '2024-02-01T00:00:00.322123Z' } : result,
        )
      }
      if (String(url).includes('/projects/')) return Response.json(project)
      if (String(url).includes('/completed/')) {
        const changed = { ...old, completed_at: '2024-02-01T00:00:00.322123Z' }
        return Response.json({
          items: [posts.length ? result : reason === 'changedTime' ? changed : old],
          next_cursor: null,
        })
      }
      return Response.json({ results: reason === 'reopened' ? [original] : [], next_cursor: null })
    })
    const approved = { title, due, done: expected.status === 'done' }
    const outcome = apply({ title: project.name, expected, item, stamp: link.stamp, exclusive: true, approved })
    if (['title', 'deadline'].includes(reason)) await outcome
    else await expect(outcome).rejects.toBeDefined()
    if (reason === 'reconcile') await reconcile(row.id, (await db.taskLinks.get(row.id))!.write!.id)
    const saved = await db.taskLinks.get(row.id)
    expect(posts.map((body) => JSON.parse(body))).toEqual(
      ['reopened', 'changedTime', 'reopenRequested'].includes(reason)
        ? []
        : [due ? { deadline_date: due } : { content: title }],
    )
    if (reason === 'staleResponse') expect(saved?.write).toBeDefined()
    else if (posts.length) {
      expect(saved?.baseline).toEqual(approved)
      expect(saved?.write).toBeUndefined()
    }
    expect((await db.tasks.get(row.id))?.status).toBe(expected.status)
  },
)
it.each(['matched', 'different', 'offline', 'edited', 'revoked', 'staleAttempt'])(
  'recovers without replay after reopening the database on %s',
  async (reason) => {
    const item = await todoistObservation(original, 'work', settings)
    if (!item) throw Error()
    const expected = { ...row, title: '変更後', revision: 2 }
    const approved = { ...baseline, title: expected.title }
    await db.tasks.put(expected)
    await db.taskLinks.update(row.id, { version: item.version })
    const session = () =>
      todoistEdit(
        db,
        {
          account,
          token,
          settings,
          signal: new AbortController().signal,
          current: () => true,
          verifyTodoist: async () => true,
        },
        selection,
      )
    let sent = false
    send.mockImplementation(async (url, init) => {
      if (init?.method === 'POST') {
        sent = true
        throw Error()
      }
      if (String(url).includes('/projects/')) return Response.json(project)
      return Response.json({
        results: [sent && reason !== 'different' ? { ...original, content: expected.title } : original],
        next_cursor: null,
      })
    })
    await expect(
      session().apply({ title: project.name, expected, stamp: link.stamp, item, exclusive: true, approved }),
    ).rejects.toBeDefined()
    expect(sent).toBe(true)
    const name = db.name
    db.close()
    db = new AppDB(name)
    const pending = (await db.taskLinks.get(row.id))?.write
    if (!pending) throw Error()
    expect(pending.result).toEqual(approved)
    const calls = send.mock.calls.length
    if (reason === 'edited') await db.tasks.update(row.id, { revision: 3, title: 'さらに編集' })
    if (reason === 'revoked') await db.todoistEpoch.put({ id: 'current', revision: null })
    const service = session()
    if (reason === 'offline') await service.abandon(row.id, pending.id)
    else {
      const attempt = reason === 'staleAttempt' ? crypto.randomUUID() : pending.id
      const result = service.reconcile(row.id, attempt)
      if (reason === 'matched') await result
      else await expect(result).rejects.toBeDefined()
    }
    const latest = await db.taskLinks.get(row.id)
    expect(latest?.baseline).toEqual(reason === 'matched' ? approved : baseline)
    expect(latest?.write).toEqual(['matched', 'offline'].includes(reason) ? undefined : pending)
    expect((await db.tasks.get(row.id))?.title).toBe(reason === 'edited' ? 'さらに編集' : expected.title)
    if (['offline', 'revoked', 'staleAttempt'].includes(reason)) expect(send.mock.calls).toHaveLength(calls)
    expect(send.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
  },
)

it.each(['single', 'child', 'unknown', 'recovery', 'moved', 'missing'])(
  'merges only independent remote changes including recovery on %s',
  async (reason) => {
    const { apply, reconcile } = todoistEdit(
      db,
      {
        account,
        token,
        settings,
        signal: new AbortController().signal,
        current: () => true,
        verifyTodoist: async () => true,
      },
      selection,
    )
    const due = '2025-03-04'
    const initial = {
      ...original,
      deadline: { date: due },
      parent_id: reason === 'child' ? 'parent' : reason === 'unknown' ? undefined : null,
    }
    const item = await todoistObservation(initial, 'work', settings)
    if (!item) throw Error()
    const expected = { ...row, revision: 2, title: '変更' }
    await db.tasks.put(expected)
    const approved = { title: expected.title, done: false, due }
    let posts = 0
    send.mockImplementation(async (url, init) => {
      if (init?.method === 'POST') {
        posts++
        if (reason !== 'single') throw Error()
        return Response.json({ ...initial, content: expected.title })
      }
      if (String(url).includes('/projects/')) return Response.json(project)
      return Response.json({
        results: [
          posts
            ? {
                ...initial,
                content: expected.title,
                parent_id: reason === 'moved' ? 'parent' : reason === 'missing' ? undefined : null,
              }
            : initial,
        ],
      })
    })
    const out = apply({ expected, approved, item, title: project.name, stamp: link.stamp, exclusive: true })
    if (reason === 'single') await out
    else await expect(out).rejects.toBeDefined()
    if (['child', 'unknown'].includes(reason)) {
      expect(posts).toBe(0)
      expect((await db.taskLinks.get(row.id))?.write).toBeUndefined()
      return
    }
    const saved = await db.taskLinks.get(row.id)
    if (reason !== 'single') {
      const recovery = reconcile(row.id, saved!.write!.id)
      if (reason === 'recovery') await recovery
      else await expect(recovery).rejects.toBeDefined()
    }
    const ok = reason === 'single' || reason === 'recovery'
    expect((await db.tasks.get(row.id))?.due).toBe(ok ? due : null)
    expect(!!(await db.taskLinks.get(row.id))?.write).toBe(!ok)
    expect(posts).toBe(1)
  },
)
