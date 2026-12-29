import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it } from 'vitest'
import {
  allowDashboard,
  readDashboard,
  recoverDashboard,
  resetDashboard,
  revokeDashboard,
} from '../src/dashboard-permission'
import { dashboardStorage } from '../src/dashboard-storage'
import { AppDB } from '../src/db'

let db: AppDB
beforeEach(() => {
  db = new AppDB('dashboard-grant')
})
afterEach(() => db.delete())
const grant = (expected?: string) => allowDashboard(db, expected, 'https://example.invalid', true, false, () => true)
function native(available = true) {
  const values = new Map<string, string>()
  const kv = {
    get: async (k: string) => values.get(k) ?? '',
    set: async (k: string, v: string) => {
      values.set(k, v)
      return available
    },
  }
  return dashboardStorage(kv, kv, kv, undefined)
}
it('rejects a stale initial grant after a full enable and revoke cycle', async () => {
  const first = await grant()
  await revokeDashboard(db, native(), first.generation)
  await expect(grant()).rejects.toThrow()
  const next = await grant((await readDashboard(db))?.generation)
  await expect(revokeDashboard(db, native(), first.generation)).rejects.toThrow()
  expect(await readDashboard(db)).toEqual(next)
})
it('blocks grants until cleanup succeeds after a restart', async () => {
  const first = await grant()
  await expect(revokeDashboard(db, native(false), first.generation)).rejects.toThrow()
  db.close()
  await db.open()
  const pending = await readDashboard(db)
  expect(pending?.state).toBe('pending')
  await expect(grant(pending?.generation)).rejects.toThrow()
  await revokeDashboard(db, native(), pending!.generation)
  expect((await readDashboard(db))?.state).toBe('off')
})
it('serializes grants across concurrent attempts', async () => {
  const results = await Promise.allSettled([grant(), grant()])
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
})
it.each(['privacy', 'all'] as const)('checks deletion %s', async (scope) => {
  await db.deletion.put({ scope, id: 'unknown' })
  await expect(grant()).rejects.toThrow()
  expect(await readDashboard(db)).toBeUndefined()
})
it('invalidates outstanding approvals during a privacy transition even when off', async () => {
  const kv = native()
  await resetDashboard(db, kv)
  await expect(grant()).rejects.toThrow()
})
it('keeps a privacy barrier while the settings write is unresolved', async () => {
  const first = await grant()
  let retry = false
  await resetDashboard(db, native(), undefined, async () => {
    const current = await readDashboard(db)
    expect(current?.state).toBe('pending')
    await expect(grant(current?.generation)).rejects.toThrow()
    retry = true
  })
  expect(retry).toBe(true)
  expect((await readDashboard(db))?.generation).not.toEqual(first.generation)
})
it('rejects an obsolete reset before changing the active grant', async () => {
  const first = await grant()
  await expect(resetDashboard(db, native(), async () => false)).rejects.toThrow()
  expect(await readDashboard(db)).toEqual(first)
})
it.each([undefined, 'https://other.invalid'])('clears a previous site on build change %s', async (site) => {
  await grant()
  await recoverDashboard(db, native(), site)
  expect((await readDashboard(db))?.state).toBe('off')
})
it('removes a malformed grant rather than reusing unverified flags', async () => {
  const first = await grant()
  await db.dashboard.put({ ...first, tasks: 'yes' } as never)
  await recoverDashboard(db, native(), first.origin)
  expect((await readDashboard(db))?.state).toBe('off')
})
it('retains intentional activation only for the same origin', async () => {
  const first = await grant()
  await recoverDashboard(db, native(), first.origin)
  expect(await readDashboard(db)).toEqual(first)
})
it('rolls back a grant if the approval screen closes during commit', async () => {
  let calls = 0
  await expect(
    allowDashboard(db, undefined, 'https://example.invalid', true, true, () => ++calls === 1),
  ).rejects.toThrow()
  expect(await readDashboard(db)).toBeUndefined()
})
it('never enables an empty selection', async () => {
  await expect(allowDashboard(db, undefined, 'https://example.invalid', false, false, () => true)).rejects.toThrow()
  expect(await readDashboard(db)).toBeUndefined()
})
it('clears ownership on a full deletion and invalidates the original screen', async () => {
  const { deleteAllData } = await import('../src/db')
  await deleteAllData(db)
  await expect(grant()).rejects.toThrow()
  expect((await readDashboard(db))?.state).toBe('off')
})
it('removes unowned native data after loss of the database', async () => {
  const { briefKey, versionKey } = await import('../src/dashboard-package')
  const values = new Map([
    [briefKey, '過去の本文'],
    [versionKey, '1'],
  ])
  const kv = {
    get: async (k: string) => values.get(k) ?? '',
    set: async (k: string, v: string) => {
      values.set(k, v)
      return true
    },
  }
  const store = dashboardStorage(kv, kv, kv, {
    request: (_name: string, work: () => Promise<void>) => work(),
  } as LockManager)
  await recoverDashboard(db, store, 'https://example.invalid')
  expect(values.get(briefKey)).toBe('')
  expect(values.get(versionKey)).toBe('')
})

it('blocks approval throughout orphan cleanup and retries on a general build', async () => {
  const { briefKey, versionKey } = await import('../src/dashboard-package')
  const values = new Map([
    [briefKey, '古い本文'],
    [versionKey, '1'],
  ])
  let reject = true
  let blocked = false
  const kv = {
    get: async (k: string) => values.get(k) ?? '',
    set: async (k: string, v: string) => {
      if (reject) {
        if (k === briefKey)
          blocked = await grant().then(
            () => false,
            () => true,
          )
        return false
      }
      values.set(k, v)
      return true
    },
  }
  const store = dashboardStorage(kv, kv, kv, undefined)
  await expect(recoverDashboard(db, store, 'https://example.invalid')).rejects.toThrow()
  expect(blocked).toBe(true)
  expect((await readDashboard(db))?.state).toBe('pending')
  reject = false
  await recoverDashboard(db, store, undefined)
  expect((await readDashboard(db))?.state).toBe('off')
  expect(values.get(briefKey)).toBe('')
})
it('retains the cleanup marker when the bridge cannot erase an orphan', async () => {
  const store = { get: async () => '1', set: async () => false }
  await expect(
    recoverDashboard(db, dashboardStorage(store, store, store, undefined), 'https://example.invalid'),
  ).rejects.toThrow()
  expect((await readDashboard(db))?.state).toBe('pending')
})
it('preserves pending cleanup even if native presence cannot be checked', async () => {
  const kv = {
    get: async () => {
      throw Error()
    },
    set: async () => false,
  }
  await expect(
    recoverDashboard(db, dashboardStorage(kv, kv, kv, undefined), 'https://example.invalid'),
  ).rejects.toThrow()
  expect((await readDashboard(db))?.state).toBe('pending')
})
it('preserves an initial publication that commits before recovery obtains the lock', async () => {
  const first = await grant()
  await db.dashboard.put({ id: 'current', state: 'pending', generation: first.generation })
  let writes = 0
  const kv = {
    get: async () => '',
    set: async () => {
      writes++
      return true
    },
  }
  const store = dashboardStorage(kv, kv, kv, {
    request: async (_name: string, work: () => Promise<void>) => {
      await db.dashboard.put(first)
      await work()
    },
  } as LockManager)
  await recoverDashboard(db, store, first.origin)
  expect(await readDashboard(db)).toEqual(first)
  expect(writes).toBe(0)
})
it('rechecks the destination on a general build when a pending publication commits', async () => {
  const first = await grant()
  await db.dashboard.put({ id: 'current', state: 'pending', generation: first.generation })
  const values = new Map<string, string>()
  const kv = {
    get: async (k: string) => values.get(k) ?? '',
    set: async (k: string, v: string) => {
      values.set(k, v)
      return true
    },
  }
  const store = dashboardStorage(kv, kv, kv, {
    request: async (_name: string, work: () => Promise<void>) => {
      await db.dashboard.put(first)
      await work()
    },
  } as LockManager)
  await recoverDashboard(db, store, undefined)
  expect((await readDashboard(db))?.state).toBe('off')
})
