// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { withoutKeys } from '../src/config'
import { AppDB } from '../src/db'
import { caldavAccount } from '../src/personal-task-account'
import { CALDAV_ORIGINS } from '../src/providers'

const { current: caldavCurrent, select: selectCaldavProject } = caldavAccount

import { AppStore } from '../src/ui/store'
import { memStore } from './helpers/ui'

let db: AppDB
beforeEach(() => {
  vi.stubGlobal('origin', 'https://app.invalid')
  ;(CALDAV_ORIGINS as Set<string>).add(connection.origin)
  db = new AppDB(crypto.randomUUID())
})
afterEach(async () => {
  await db.delete()
  vi.unstubAllGlobals()
  ;(CALDAV_ORIGINS as Set<string>).clear()
  vi.restoreAllMocks()
})
const connection = {
  origin: 'https://tasks.example.invalid',
  apiKey: 'g2cal_' + 'a'.repeat(43),
  generation: crypto.randomUUID(),
}
it('allows a clean retry after credential persistence fails', async () => {
  const kv = memStore()
  const store = await AppStore.open(kv, db)
  vi.spyOn(kv, 'set').mockResolvedValueOnce(false)
  const connect = () => store.update((s) => ({ ...s, caldav: connection }))
  await expect(connect()).rejects.toThrow()
  expect(await caldavCurrent(db, connection.generation)).toBe(false)
  await connect()
  expect(await caldavCurrent(db, connection.generation)).toBe(true)
  expect(withoutKeys(store.get().settings).caldav).toBeNull()
})
it('disables access before a failed disconnect and permits removal on retry', async () => {
  const kv = memStore()
  const store = await AppStore.open(kv, db)
  await store.update((s) => ({ ...s, caldav: connection }))
  await selectCaldavProject(db, undefined, { account: connection.generation, list: 'one' }, () => true)
  vi.spyOn(kv, 'set').mockResolvedValueOnce(false)
  const disconnect = () => store.update((s) => ({ ...s, caldav: null }))
  await expect(disconnect()).rejects.toThrow()
  expect(await db.taskSelections.count()).toBe(0)
  expect(await caldavCurrent(db, connection.generation)).toBe(false)
  await disconnect()
  expect(store.get().settings.caldav).toBeNull()
})
it.each(['readback', 'transaction'])(
  'leaves an interrupted connection unusable and removable after restart at %s',
  async (failure) => {
    const kv = memStore()
    const store = await AppStore.open(kv, db)
    if (failure === 'readback') vi.spyOn(kv, 'get').mockResolvedValueOnce('').mockRejectedValueOnce(Error())
    else vi.spyOn(db.caldavEpoch, 'put').mockRejectedValueOnce(Error())
    await expect(store.update((s) => ({ ...s, caldav: connection }))).rejects.toThrow()
    db.close()
    await db.open()
    const reopened = await AppStore.open(kv, db)
    expect(reopened.get().settings.caldav).toEqual(connection)
    expect(await caldavCurrent(db, connection.generation)).toBe(false)
    await expect(
      selectCaldavProject(db, undefined, { account: connection.generation, list: 'old' }, () => true),
    ).rejects.toThrow()
    await reopened.update((s) => ({ ...s, caldav: null }))
    const next = { ...connection, generation: crypto.randomUUID() }
    await reopened.update((s) => ({ ...s, caldav: next }))
    expect(await caldavCurrent(db, next.generation)).toBe(true)
    expect(await caldavCurrent(db, connection.generation)).toBe(false)
  },
)
it('keeps the old connection disabled across restart when removing credentials fails', async () => {
  const kv = memStore()
  const store = await AppStore.open(kv, db)
  await store.update((s) => ({ ...s, caldav: connection }))
  await selectCaldavProject(db, undefined, { account: connection.generation, list: 'inbox' }, () => true)
  vi.spyOn(kv, 'set').mockResolvedValueOnce(false)
  await expect(store.update((s) => ({ ...s, caldav: null }))).rejects.toThrow()
  db.close()
  await db.open()
  const reopened = await AppStore.open(kv, db)
  expect(reopened.get().settings.caldav).toEqual(connection)
  expect(await db.taskSelections.count()).toBe(0)
  expect(await caldavCurrent(db, connection.generation)).toBe(false)
  await reopened.update((s) => ({ ...s, caldav: null }))
  expect(reopened.get().settings.caldav).toBeNull()
})
it.each([true, false])(
  'repairs an orphaned generation after settings loss, retained credential=%s',
  async (retained) => {
    const kv = memStore()
    const old = await AppStore.open(kv, db)
    await old.update((s) => ({ ...s, caldav: connection }))
    await selectCaldavProject(db, undefined, { account: connection.generation, list: 'one' }, () => true)
    const next = { ...connection, generation: crypto.randomUUID() }
    const key = Object.keys(kv.data)[0]!
    kv.data[key] = retained ? JSON.stringify({ ...old.get().settings, caldav: next }) : ''
    const reopened = await AppStore.open(kv, db)
    if (retained) await reopened.update((s) => ({ ...s, caldav: null }))
    await reopened.update((s) => ({ ...s, caldav: next }))
    expect(await db.taskSelections.count()).toBe(0)
    await expect(old.update((s) => ({ ...s, caldav: null }))).rejects.toThrow()
    expect(await caldavCurrent(db, next.generation)).toBe(true)
  },
)
it('does not permit a different key under an existing generation', async () => {
  const kv = memStore()
  const store = await AppStore.open(kv, db)
  await store.update((s) => ({ ...s, caldav: connection }))
  const screen = store.forScreens(() => true)
  expect(await screen.verifyCaldav(store.get().settings)).toBe(true)
  await expect(
    store.update((s) => ({ ...s, caldav: { ...connection, apiKey: 'g2cal_' + 'b'.repeat(43) } })),
  ).rejects.toThrow()
  expect(await screen.verifyCaldav(store.get().settings)).toBe(true)
  await store.update((s) => ({ ...s, privateMode: true }))
  expect(await screen.verifyCaldav(store.get().settings)).toBe(false)
})
it.each([true, false])(
  'does not restore or erase a token from a stale appearance save, originally connected=%s',
  async (connected) => {
    const kv = memStore()
    const current = await AppStore.open(kv, db)
    if (connected) await current.update((s) => ({ ...s, caldav: connection }))
    const stale = await AppStore.open(kv, db)
    await current.update((s) => ({ ...s, caldav: connected ? null : connection }))
    const before = { ...kv.data }
    await expect(stale.update((s) => ({ ...s, appearance: 'dark' }))).rejects.toThrow()
    expect(kv.data).toEqual(before)
  },
)
it('rejects direct rotation before revoking a selected project', async () => {
  const store = await AppStore.open(memStore(), db)
  await store.update((s) => ({ ...s, caldav: connection }))
  await selectCaldavProject(db, undefined, { account: connection.generation, list: 'one' }, () => true)
  await expect(
    store.update((s) => ({
      ...s,
      caldav: { ...connection, apiKey: 'g2cal_' + 'b'.repeat(43), generation: crypto.randomUUID() },
    })),
  ).rejects.toThrow()
  expect(await caldavCurrent(db, connection.generation)).toBe(true)
  expect(await db.taskSelections.get('caldav')).toMatchObject({ list: 'one' })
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
  await expect(store.forScreens(() => active).update((s) => ({ ...s, caldav: connection }))).rejects.toThrow()
  expect(await caldavCurrent(db, connection.generation)).toBe(false)
})
it('verifies a disconnected probe and a connected page against native settings', async () => {
  const kv = memStore()
  const store = await AppStore.open(kv, db)
  const screen = store.forScreens(() => true)
  const other = await AppStore.open(kv, db)
  expect(await screen.verifyCaldav(store.get().settings)).toBe(true)
  await other.update((s) => ({ ...s, caldav: connection }))
  expect(await screen.verifyCaldav(store.get().settings)).toBe(false)
  const old = other.get().settings
  await other.update((s) => ({ ...s, caldav: null }))
  expect(await other.forScreens(() => true).verifyCaldav(old)).toBe(false)
})

import { containsIntegrationKey } from '../src/config'

it('rejects a stored Caldav token in unsaved provider tests', async () => {
  const store = await AppStore.open(memStore(), db)
  await store.update((s) => ({ ...s, caldav: connection }))
  expect(containsIntegrationKey('prefix' + connection.apiKey, store.get().settings)).toBe(true)
})
it('refuses a disconnected probe if another screen has since stored a speech key', async () => {
  const kv = memStore()
  const store = await AppStore.open(kv, db)
  const other = await AppStore.open(kv, db)
  const screen = store.forScreens(() => true)
  expect(await screen.verifyCaldav(store.get().settings)).toBe(true)
  await other.update((s) => {
    const changed = structuredClone(s)
    changed.sttProviders[0]!.endpoint.apiKey = connection.apiKey
    return changed
  })
  expect(await screen.verifyCaldav(store.get().settings)).toBe(false)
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
  expect(await screen.verifyCaldav(expected)).toBe(false)
  expect(await screen.verifyCaldav(store.get().settings)).toBe(true)
})
