import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { AppDB } from '../src/db'
import { reviewImport } from '../src/task-import'
import { todoistItems } from '../src/todoist-projects'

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
const event = {
  id: 2,
  object_type: 'item',
  object_id: 'one',
  event_type: 'deleted',
  parent_project_id: 'work',
  event_date: '2024-05-01T12:34:56Z',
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
function responses(id = 2) {
  for (const v of [
    project,
    { results: [{ ...event, id }], next_cursor: null },
    project,
    project,
    { results: [], next_cursor: null },
    project,
  ])
    send.mockResolvedValueOnce(Response.json(v))
}
it.each(['ok', 'private', 'link', 'disconnect', 'changed', 'closed', 'conflict', 'other-baseline'])(
  'checks deletion authority through the local commit %s',
  async (reason) => {
    const controller = new AbortController()
    const active = () => !controller.signal.aborted
    const verified = async () => true
    const reader = todoistItems(
      { account, token, settings, signal: controller.signal, current: active, verifyTodoist: verified },
      selection,
      () => db.taskSelections.get('todoist'),
    ).deletion(link.remote, link.version, '仕事')
    responses()
    const item = await reader.observe()
    if ('error' in item) throw Error()
    if (reason === 'conflict') await db.tasks.update(row.id, { revision: 2, urgent: true })
    if (reason === 'other-baseline') await db.taskLinks.update(row.id, { version: 'changed' })
    const review = reviewImport({ db, settings, active, verified }, selection, item, reader)
    if (reason === 'other-baseline') {
      await expect(review).rejects.toThrow()
      return
    }
    const action = await review
    if (reason === 'conflict') {
      expect(action?.kind).toBe('conflict')
      expect(action?.apply).toBeUndefined()
      return
    }
    if (!action?.apply || action.kind !== 'deleteLocal') throw Error()
    if (reason === 'private') await db.tasks.update(row.id, { revision: 2, urgent: true })
    if (reason === 'link') await db.taskLinks.update(row.id, { stamp: crypto.randomUUID() })
    if (reason === 'closed') controller.abort()
    if (reason === 'disconnect') await db.todoistEpoch.put({ id: 'current', revision: null })
    responses(reason === 'changed' ? 3 : 2)
    if (reason === 'ok') await action.apply()
    else await expect(action.apply()).rejects.toThrow()
    expect(await db.taskLinks.count()).toBe(reason === 'ok' ? 0 : 1)
    expect(await db.tasks.count()).toBe(reason === 'ok' ? 0 : 1)
    await expect(action.apply()).rejects.toThrow()
  },
)
