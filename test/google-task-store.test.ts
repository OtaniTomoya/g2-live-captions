// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { newResetId, withoutKeys } from '../src/config'
import { AppDB } from '../src/db'
import { googleTaskAccountCurrent, selectGoogleTaskList } from '../src/google-task-account'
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
  origin: 'https://auth.invalid',
  generation: newResetId(),
  envelope: btoa('x'.repeat(12)) + '.' + btoa('y'.repeat(24)),
}
it('allows a clean retry after credential persistence fails', async () => {
  const kv = memStore()
  const store = await AppStore.open(kv, db)
  vi.spyOn(kv, 'set').mockResolvedValueOnce(false)
  const connect = () => store.update((s) => ({ ...s, googleTasks: connection }))
  await expect(connect()).rejects.toThrow()
  expect(await googleTaskAccountCurrent(db, connection.generation)).toBe(false)
  await connect()
  expect(await googleTaskAccountCurrent(db, connection.generation)).toBe(true)
  expect(withoutKeys(store.get().settings).googleTasks).toBeNull()
})
it('disables access before a failed disconnect and permits removal on retry', async () => {
  const kv = memStore()
  const store = await AppStore.open(kv, db)
  await store.update((s) => ({ ...s, googleTasks: connection }))
  await selectGoogleTaskList(db, undefined, { account: connection.generation, list: 'one' }, () => true)
  vi.spyOn(kv, 'set').mockResolvedValueOnce(false)
  const disconnect = () => store.update((s) => ({ ...s, googleTasks: null }))
  await expect(disconnect()).rejects.toThrow()
  expect(await db.taskSelections.count()).toBe(0)
  expect(await googleTaskAccountCurrent(db, connection.generation)).toBe(false)
  await disconnect()
  expect(store.get().settings.googleTasks).toBeNull()
})
it.each(['readback', 'transaction'])(
  'leaves an interrupted connection unusable and removable after restart at %s',
  async (failure) => {
    const kv = memStore()
    const store = await AppStore.open(kv, db)
    if (failure === 'readback') vi.spyOn(kv, 'get').mockResolvedValueOnce('').mockRejectedValueOnce(Error())
    else vi.spyOn(db.googleTasksEpoch, 'put').mockRejectedValueOnce(Error())
    await expect(store.update((s) => ({ ...s, googleTasks: connection }))).rejects.toThrow()
    db.close()
    await db.open()
    const reopened = await AppStore.open(kv, db)
    expect(reopened.get().settings.googleTasks).toEqual(connection)
    expect(await googleTaskAccountCurrent(db, connection.generation)).toBe(false)
    await expect(
      selectGoogleTaskList(db, undefined, { account: connection.generation, list: 'old' }, () => true),
    ).rejects.toThrow()
    await reopened.update((s) => ({ ...s, googleTasks: null }))
    const next = { ...connection, generation: newResetId() }
    await reopened.update((s) => ({ ...s, googleTasks: next }))
    expect(await googleTaskAccountCurrent(db, next.generation)).toBe(true)
    expect(await googleTaskAccountCurrent(db, connection.generation)).toBe(false)
  },
)
it('keeps the old connection disabled across restart when removing credentials fails', async () => {
  const kv = memStore()
  const store = await AppStore.open(kv, db)
  await store.update((s) => ({ ...s, googleTasks: connection }))
  await selectGoogleTaskList(db, undefined, { account: connection.generation, list: 'inbox' }, () => true)
  vi.spyOn(kv, 'set').mockResolvedValueOnce(false)
  await expect(store.update((s) => ({ ...s, googleTasks: null }))).rejects.toThrow()
  db.close()
  await db.open()
  const reopened = await AppStore.open(kv, db)
  expect(reopened.get().settings.googleTasks).toEqual(connection)
  expect(await db.taskSelections.count()).toBe(0)
  expect(await googleTaskAccountCurrent(db, connection.generation)).toBe(false)
  await reopened.update((s) => ({ ...s, googleTasks: null }))
  expect(reopened.get().settings.googleTasks).toBeNull()
})
it.each([true, false])(
  'repairs an orphaned generation after settings loss, retained credential=%s',
  async (retained) => {
    const kv = memStore()
    const old = await AppStore.open(kv, db)
    await old.update((s) => ({ ...s, googleTasks: connection }))
    await selectGoogleTaskList(db, undefined, { account: connection.generation, list: 'one' }, () => true)
    const next = { ...connection, generation: newResetId() }
    const key = Object.keys(kv.data)[0]!
    kv.data[key] = retained ? JSON.stringify({ ...old.get().settings, googleTasks: next }) : ''
    const reopened = await AppStore.open(kv, db)
    if (retained) await reopened.update((s) => ({ ...s, googleTasks: null }))
    await reopened.update((s) => ({ ...s, googleTasks: next }))
    expect(await db.taskSelections.count()).toBe(0)
    await expect(old.update((s) => ({ ...s, googleTasks: null }))).rejects.toThrow()
    expect(await googleTaskAccountCurrent(db, next.generation)).toBe(true)
  },
)
