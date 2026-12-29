// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { containsIntegrationKey, containsStoredKey, withoutKeys } from '../src/config'
import { AppDB } from '../src/db'
import { CALDAV_ORIGINS } from '../src/providers'
import { AppStore } from '../src/ui/store'
import { memStore } from './helpers/ui'

const origin = 'https://tasks.example.invalid'
const caldav = { origin, generation: crypto.randomUUID(), apiKey: 'g2cal_' + 'Z'.repeat(43) }
const todoist = { generation: crypto.randomUUID(), apiKey: 'T'.repeat(40) }
let db: AppDB
beforeEach(() => {
  db = new AppDB(crypto.randomUUID())
  vi.stubGlobal('origin', 'https://app.invalid')
  ;(CALDAV_ORIGINS as Set<string>).add(origin)
})
afterEach(async () => {
  await db.delete()
  vi.unstubAllGlobals()
  ;(CALDAV_ORIGINS as Set<string>).clear()
})
it.each([true, false])('blocks stale saves across services connected=%s', async (connected) => {
  const kv = memStore()
  const current = await AppStore.open(kv, db)
  if (connected) await current.update((s) => ({ ...s, caldav }))
  const old = await AppStore.open(kv, db)
  await current.update((s) => ({ ...s, caldav: connected ? null : caldav }))
  const before = { ...kv.data }
  await expect(old.update((s) => ({ ...s, todoist }))).rejects.toThrow()
  expect(kv.data).toEqual(before)
})
it('allows offline disconnection after a build destination change', async () => {
  const store = await AppStore.open(memStore(), db)
  await store.update((s) => ({ ...s, caldav }))
  ;(CALDAV_ORIGINS as Set<string>).clear()
  expect(await store.forScreens(() => true).verifyCaldav(store.get().settings)).toBe(false)
  await store.update((s) => ({ ...s, caldav: null }))
  expect(store.get().settings.caldav).toBeNull()
})
it('protects raw, Basic and unpadded variants', async () => {
  const store = await AppStore.open(memStore(), db)
  await store.update((s) => ({ ...s, caldav }))
  const settings = store.get().settings
  for (const key of [caldav.apiKey, btoa('g2:' + caldav.apiKey), btoa('g2:' + caldav.apiKey).replace(/=+$/, '')]) {
    expect(containsIntegrationKey(key, settings)).toBe(true)
    expect(containsStoredKey(key, settings)).toBe(true)
    expect(JSON.stringify(withoutKeys(settings))).not.toContain(key)
  }
})
it.each(['all', 'privacy'] as const)('disables use and activation while %s deletion is pending', async (scope) => {
  const store = await AppStore.open(memStore(), db)
  const screen = store.forScreens(() => true)
  await db.deletion.put({ scope, id: crypto.randomUUID() })
  expect(await screen.verifyCaldav(store.get().settings)).toBe(false)
  await expect(screen.updateCaldav(store.get().settings, caldav, () => true)).rejects.toThrow()
  expect((await db.caldavEpoch.get('current'))?.revision ?? null).toBeNull()
  expect(store.get().settings.caldav).toBeNull()
})
it('leaves the current account intact on a direct origin change', async () => {
  const store = await AppStore.open(memStore(), db)
  await store.update((s) => ({ ...s, caldav }))
  const allowed = CALDAV_ORIGINS as Set<string>
  allowed.clear()
  const other = 'https://other.example.invalid'
  allowed.add(other)
  await expect(store.update((s) => ({ ...s, caldav: { ...caldav, origin: other } }))).rejects.toThrow()
  expect((await db.caldavEpoch.get('current'))?.revision).toBe(caldav.generation)
  expect(store.get().settings.caldav).toEqual(caldav)
})
it('refuses a change to two dedicated accounts in one save', async () => {
  const store = await AppStore.open(memStore(), db)
  await expect(store.update((s) => ({ ...s, caldav, todoist }))).rejects.toThrow()
  expect(await db.caldavEpoch.count()).toBe(0)
  expect(await db.todoistEpoch.count()).toBe(0)
})

it.each(['revoke', 'privacy'] as const)('rechecks authority after the last settings read on %s', async (mode) => {
  const kv = memStore()
  const store = await AppStore.open(kv, db)
  await store.update((s) => ({ ...s, caldav }))
  const get = kv.get
  vi.spyOn(kv, 'get').mockImplementationOnce(async (key) => {
    const raw = await get(key)
    if (mode === 'revoke') await db.caldavEpoch.put({ id: 'current', revision: null })
    else await db.deletion.put({ scope: 'privacy', id: crypto.randomUUID() })
    return raw
  })
  expect(await store.forScreens(() => true).verifyCaldav(store.get().settings)).toBe(false)
})
it.each(['privacy', 'all'] as const)(
  'permits only offline disconnection under a privacy marker, pending=%s',
  async (scope) => {
    const kv = memStore()
    const store = await AppStore.open(kv, db)
    await store.update((s) => ({ ...s, caldav }))
    await db.taskSelections.put({
      service: 'caldav',
      account: caldav.generation,
      list: 'work',
      generation: crypto.randomUUID(),
      importStamp: crypto.randomUUID(),
    })
    const id = crypto.randomUUID()
    await db.deletion.put({ scope, id })
    const reopened = await AppStore.open(kv, db)
    const remove = reopened.forScreens(() => true).updateCaldav(reopened.get().settings, null, () => true)
    if (scope === 'all') {
      await expect(remove).rejects.toThrow()
      expect(await db.taskSelections.get('caldav')).toBeDefined()
    } else {
      await remove
      expect(reopened.get().settings.privateMode).toBe(true)
      expect(await db.taskSelections.get('caldav')).toBeUndefined()
      expect((await db.caldavEpoch.get('current'))?.revision).toBeNull()
      expect((await AppStore.open(kv, db)).get().settings.caldav).toBeNull()
    }
    expect((await db.deletion.get(scope))?.id).toBe(id)
  },
)
