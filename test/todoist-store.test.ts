// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { withoutKeys } from '../src/config'
import { AppDB } from '../src/db'
import { selectTodoistProject, todoistCurrent } from '../src/todoist-account'
import { AppStore } from '../src/ui/store'
import { memStore } from './helpers/ui'

let db: AppDB
beforeEach(() => {
  db = new AppDB(crypto.randomUUID())
})
afterEach(async () => {
  await db.delete()
  vi.restoreAllMocks()
})
const connection = {
  apiKey: 'a'.repeat(40),
  generation: crypto.randomUUID(),
}
it('allows a clean retry after credential persistence fails', async () => {
  const kv = memStore()
  const store = await AppStore.open(kv, db)
  vi.spyOn(kv, 'set').mockResolvedValueOnce(false)
  const connect = () => store.update((s) => ({ ...s, todoist: connection }))
  await expect(connect()).rejects.toThrow()
  expect(await todoistCurrent(db, connection.generation)).toBe(false)
  await connect()
  expect(await todoistCurrent(db, connection.generation)).toBe(true)
  expect(withoutKeys(store.get().settings).todoist).toBeNull()
})
it('disables access before a failed disconnect and permits removal on retry', async () => {
  const kv = memStore()
  const store = await AppStore.open(kv, db)
  await store.update((s) => ({ ...s, todoist: connection }))
  await selectTodoistProject(db, undefined, { account: connection.generation, list: 'one' }, () => true)
  vi.spyOn(kv, 'set').mockResolvedValueOnce(false)
  const disconnect = () => store.update((s) => ({ ...s, todoist: null }))
  await expect(disconnect()).rejects.toThrow()
  expect(await db.taskSelections.count()).toBe(0)
  expect(await todoistCurrent(db, connection.generation)).toBe(false)
  await disconnect()
  expect(store.get().settings.todoist).toBeNull()
})
it.each(['readback', 'transaction'])(
  'leaves an interrupted connection unusable and removable after restart at %s',
  async (failure) => {
    const kv = memStore()
    const store = await AppStore.open(kv, db)
    if (failure === 'readback') vi.spyOn(kv, 'get').mockResolvedValueOnce('').mockRejectedValueOnce(Error())
    else vi.spyOn(db.todoistEpoch, 'put').mockRejectedValueOnce(Error())
    await expect(store.update((s) => ({ ...s, todoist: connection }))).rejects.toThrow()
    db.close()
    await db.open()
    const reopened = await AppStore.open(kv, db)
    expect(reopened.get().settings.todoist).toEqual(connection)
    expect(await todoistCurrent(db, connection.generation)).toBe(false)
    await expect(
      selectTodoistProject(db, undefined, { account: connection.generation, list: 'old' }, () => true),
    ).rejects.toThrow()
    await reopened.update((s) => ({ ...s, todoist: null }))
    const next = { ...connection, generation: crypto.randomUUID() }
    await reopened.update((s) => ({ ...s, todoist: next }))
    expect(await todoistCurrent(db, next.generation)).toBe(true)
    expect(await todoistCurrent(db, connection.generation)).toBe(false)
  },
)
it('keeps the old connection disabled across restart when removing credentials fails', async () => {
  const kv = memStore()
  const store = await AppStore.open(kv, db)
  await store.update((s) => ({ ...s, todoist: connection }))
  await selectTodoistProject(db, undefined, { account: connection.generation, list: 'inbox' }, () => true)
  vi.spyOn(kv, 'set').mockResolvedValueOnce(false)
  await expect(store.update((s) => ({ ...s, todoist: null }))).rejects.toThrow()
  db.close()
  await db.open()
  const reopened = await AppStore.open(kv, db)
  expect(reopened.get().settings.todoist).toEqual(connection)
  expect(await db.taskSelections.count()).toBe(0)
  expect(await todoistCurrent(db, connection.generation)).toBe(false)
  await reopened.update((s) => ({ ...s, todoist: null }))
  expect(reopened.get().settings.todoist).toBeNull()
})
it.each([true, false])(
  'repairs an orphaned generation after settings loss, retained credential=%s',
  async (retained) => {
    const kv = memStore()
    const old = await AppStore.open(kv, db)
    await old.update((s) => ({ ...s, todoist: connection }))
    await selectTodoistProject(db, undefined, { account: connection.generation, list: 'one' }, () => true)
    const next = { ...connection, generation: crypto.randomUUID() }
    const key = Object.keys(kv.data)[0]!
    kv.data[key] = retained ? JSON.stringify({ ...old.get().settings, todoist: next }) : ''
    const reopened = await AppStore.open(kv, db)
    if (retained) await reopened.update((s) => ({ ...s, todoist: null }))
    await reopened.update((s) => ({ ...s, todoist: next }))
    expect(await db.taskSelections.count()).toBe(0)
    await expect(old.update((s) => ({ ...s, todoist: null }))).rejects.toThrow()
    expect(await todoistCurrent(db, next.generation)).toBe(true)
  },
)
it('does not permit a different key under an existing generation', async () => {
  const kv = memStore()
  const store = await AppStore.open(kv, db)
  await store.update((s) => ({ ...s, todoist: connection }))
  const screen = store.forScreens(() => true)
  expect(await screen.verifyTodoist(store.get().settings)).toBe(true)
  await expect(store.update((s) => ({ ...s, todoist: { ...connection, apiKey: 'b'.repeat(40) } }))).rejects.toThrow()
  expect(await screen.verifyTodoist(store.get().settings)).toBe(true)
  await store.update((s) => ({ ...s, privateMode: true }))
  expect(await screen.verifyTodoist(store.get().settings)).toBe(false)
})
it.each([true, false])(
  'does not restore or erase a token from a stale appearance save, originally connected=%s',
  async (connected) => {
    const kv = memStore()
    const current = await AppStore.open(kv, db)
    if (connected) await current.update((s) => ({ ...s, todoist: connection }))
    const stale = await AppStore.open(kv, db)
    await current.update((s) => ({ ...s, todoist: connected ? null : connection }))
    const before = { ...kv.data }
    await expect(stale.update((s) => ({ ...s, appearance: 'dark' }))).rejects.toThrow()
    expect(kv.data).toEqual(before)
  },
)
it('rejects direct rotation before revoking a selected project', async () => {
  const store = await AppStore.open(memStore(), db)
  await store.update((s) => ({ ...s, todoist: connection }))
  await selectTodoistProject(db, undefined, { account: connection.generation, list: 'one' }, () => true)
  await expect(
    store.update((s) => ({ ...s, todoist: { apiKey: 'b'.repeat(40), generation: crypto.randomUUID() } })),
  ).rejects.toThrow()
  expect(await todoistCurrent(db, connection.generation)).toBe(true)
  expect(await db.taskSelections.get('todoist')).toMatchObject({ list: 'one' })
})
it('never activates a credential after screen expiry during persistence', async () => {
  const kv = memStore()
  let active = true
  const store = await AppStore.open(kv, db)
  const set = kv.set
  kv.set = async (k, v) => {
    active = false
    return set(k, v)
  }
  await expect(store.forScreens(() => active).update((s) => ({ ...s, todoist: connection }))).rejects.toThrow()
  expect(await todoistCurrent(db, connection.generation)).toBe(false)
})
it('verifies a disconnected probe and a connected page against native settings', async () => {
  const kv = memStore()
  const store = await AppStore.open(kv, db)
  const screen = store.forScreens(() => true)
  const other = await AppStore.open(kv, db)
  expect(await screen.verifyTodoist(store.get().settings)).toBe(true)
  await other.update((s) => ({ ...s, todoist: connection }))
  expect(await screen.verifyTodoist(store.get().settings)).toBe(false)
  const old = other.get().settings
  await other.update((s) => ({ ...s, todoist: null }))
  expect(await other.forScreens(() => true).verifyTodoist(old)).toBe(false)
})

import { containsIntegrationKey } from '../src/config'

it('rejects a stored Todoist token in unsaved provider tests', async () => {
  const store = await AppStore.open(memStore(), db)
  await store.update((s) => ({ ...s, todoist: connection }))
  expect(containsIntegrationKey('prefix' + connection.apiKey, store.get().settings)).toBe(true)
})
it('refuses a disconnected probe if another screen has since stored a speech key', async () => {
  const kv = memStore()
  const store = await AppStore.open(kv, db)
  const other = await AppStore.open(kv, db)
  const screen = store.forScreens(() => true)
  expect(await screen.verifyTodoist(store.get().settings)).toBe(true)
  await other.update((s) => {
    const changed = structuredClone(s)
    changed.sttProviders[0]!.endpoint.apiKey = connection.apiKey
    return changed
  })
  expect(await screen.verifyTodoist(store.get().settings)).toBe(false)
})

it('binds a disconnected probe to its settings snapshot after a same-store edit', async () => {
  const store = await AppStore.open(memStore(), db)
  const screen = store.forScreens(() => true)
  const expected = store.get().settings
  await store.update((s) => {
    const changed = structuredClone(s)
    changed.sttProviders[0]!.endpoint.apiKey = connection.apiKey
    return changed
  })
  expect(await screen.verifyTodoist(expected)).toBe(false)
  expect(await screen.verifyTodoist(store.get().settings)).toBe(true)
})
