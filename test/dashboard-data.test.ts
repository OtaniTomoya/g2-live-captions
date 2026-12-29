import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { dashboardData } from '../src/dashboard-data'
import { allowDashboard } from '../src/dashboard-permission'
import { AppDB } from '../src/db'
import type { Recap } from '../src/recap'
import { session } from './helpers/lifecycle'

const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const at = Date.now()
let db: AppDB
beforeEach(async () => {
  db = new AppDB(crypto.randomUUID())
  await db.tasks.add({
    id: 'test',
    title: '確認する',
    createdAt: at,
    category: '個人',
    status: 'open',
    urgent: false,
    due: null,
    revision: 1,
  })
  for (const [i, id] of ['古い要約', '新しい要約'].entries()) {
    await db.sessions.add({ ...session(id), endedAt: at + i })
    await db.recaps.add({ sessionId: id, at: at + i, points: [{ kind: 'overview', text: id }] } as Recap)
  }
})
afterEach(() => db.delete())
const grant = (tasks: boolean, recap: boolean) =>
  allowDashboard(db, undefined, 'https://site.invalid', tasks, recap, () => true)
it('does not touch recaps or session data for task-only grants', async () => {
  const get = vi.spyOn(db.sessions, 'get')
  const recaps = vi.spyOn(db.recaps, 'orderBy')
  const text = await dashboardData(db, settings, at, await grant(true, false))
  expect(text).toContain('確認する')
  expect(text).not.toContain('要約')
  expect(get).not.toHaveBeenCalled()
  expect(recaps).not.toHaveBeenCalled()
})
it('reads only the most recent summary without tasks', async () => {
  const tasks = vi.spyOn(db.tasks, 'toArray')
  const text = await dashboardData(db, settings, at, await grant(false, true))
  expect(text).toContain('新しい要約')
  expect(text).not.toMatch(/古い要約|やること/)
  expect(tasks).not.toHaveBeenCalled()
})
it('rejects permission changes, private mode and pending deletions', async () => {
  const current = await grant(true, false)
  await expect(dashboardData(db, settings, at, { ...current, recap: true })).rejects.toThrow()
  await expect(dashboardData(db, { ...settings, privateMode: true }, at, current)).rejects.toThrow()
  await db.deletion.put({ scope: 'all', id: 'test' })
  await expect(dashboardData(db, settings, at, current)).rejects.toThrow()
})
it('omits a recap being corrected or deleted', async () => {
  const current = await grant(true, true)
  await db.sessions.update('新しい要約', { speakerRecapPending: true })
  expect(await dashboardData(db, settings, at, current)).not.toContain('新しい要約')
  await db.sessions.delete('新しい要約')
  expect(await dashboardData(db, settings, at, current)).not.toContain('新しい要約')
})

import { publishDashboard } from '../src/dashboard-data'
import { briefKey, versionKey } from '../src/dashboard-package'
import { dashboardStorage, dirtyKey } from '../src/dashboard-storage'

it.each([false, true])('commits consent only after the last native write (interrupt %s)', async (interrupt) => {
  const values = new Map<string, string>()
  let foreground = true
  const kv = {
    get: async (key: string) => values.get(key) ?? '',
    set: async (key: string, value: string) => {
      values.set(key, value)
      if (key === versionKey && value === '1' && interrupt) foreground = false
      return true
    },
  }
  const native = dashboardStorage(kv, kv, kv, {
    request: (_name: string, work: () => Promise<void>) => work(),
  } as LockManager)
  const chosen = {
    id: 'current',
    generation: crypto.randomUUID(),
    state: 'active',
    origin: 'https://site.invalid',
    tasks: true,
    recap: false,
  } as const
  const result = publishDashboard(
    db,
    native,
    settings,
    chosen,
    () => foreground,
    async () => true,
    { expected: undefined },
  )
  if (interrupt) {
    await expect(result).rejects.toThrow()
    expect(values.get(briefKey)).toBe('')
    expect((await db.dashboard.get('current'))?.state).toBe('pending')
  } else {
    await result
    expect(values.get(briefKey)).toContain('確認する')
    expect(await db.dashboard.get('current')).toEqual(chosen)
  }
})

import { watchDashboard } from '../src/dashboard-refresh'

it.each([true, false])('refreshes only selected data and stops on abort (%s)', async (matching) => {
  const values = new Map<string, string>()
  const kv = {
    get: async (key: string) => values.get(key) ?? '',
    set: vi.fn(async (key: string, value: string) => {
      values.set(key, value)
      return true
    }),
  }
  const native = dashboardStorage(kv, kv, kv, {
    request: (_name: string, work: () => Promise<void>) => work(),
  } as LockManager)
  const publish = vi.spyOn(native, 'publish')
  await grant(true, false)
  const life = new AbortController()
  const warn = vi.fn()
  try {
    watchDashboard(
      db,
      native,
      matching ? 'https://site.invalid' : 'https://other.invalid',
      () => settings,
      async () => true,
      life.signal,
      warn,
    )
    if (!matching) {
      await vi.waitFor(() => expect(warn).toHaveBeenCalled())
      expect((await db.dashboard.get('current'))?.state).toBe('off')
      expect(values.get(briefKey)).toBeUndefined()
      return
    }
    await vi.waitFor(() => {
      expect(values.get(briefKey)).toContain('確認する')
      expect(values.get(versionKey)).toBe('1')
      expect(values.get(dirtyKey)).toBe('')
    })
    expect(publish).toHaveBeenCalledTimes(1)
    await publish.mock.results[0]?.value
    kv.set.mockClear()
    await db.recaps.clear()
    await db.tasks.update('test', { revision: 2 })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(kv.set).not.toHaveBeenCalled()
    await db.tasks.update('test', { title: '更新' })
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2))
    await publish.mock.results[1]?.value
    expect(values.get(briefKey)).toContain('更新')
    life.abort()
    await db.tasks.clear()
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(values.get(briefKey)).toContain('更新')
  } finally {
    life.abort()
  }
})

it('does not disable and re-enable a display already holding the verified snapshot', async () => {
  const values = new Map<string, string>()
  const kv = {
    get: async (key: string) => values.get(key) ?? '',
    set: vi.fn(async (key: string, value: string) => {
      values.set(key, value)
      return true
    }),
  }
  const native = dashboardStorage(kv, kv, kv, {
    request: (_name: string, work: () => Promise<void>) => work(),
  } as LockManager)
  await native.publish(async () => '表示')
  kv.set.mockClear()
  await native.publish(async () => '表示')
  expect(kv.set).not.toHaveBeenCalled()
})

it('clears a corrupt permission and keeps observing subsequent approvals', async () => {
  const values = new Map<string, string>([[briefKey, '残留']])
  const kv = {
    get: async (key: string) => values.get(key) ?? '',
    set: async (key: string, value: string) => {
      values.set(key, value)
      return true
    },
  }
  const native = dashboardStorage(kv, kv, kv, {
    request: (_name: string, work: () => Promise<void>) => work(),
  } as LockManager)
  await db.dashboard.put({ ...(await grant(true, false)), tasks: 'bad' } as never)
  const life = new AbortController()
  try {
    const warn = vi.fn()
    watchDashboard(
      db,
      native,
      'https://site.invalid',
      () => settings,
      async () => true,
      life.signal,
      warn,
    )
    await vi.waitFor(() => expect(warn).toHaveBeenCalled())
    expect(values.get(briefKey)).toBe('')
    await allowDashboard(
      db,
      (await db.dashboard.get('current'))?.generation,
      'https://site.invalid',
      true,
      false,
      () => true,
    )
    await vi.waitFor(() => expect(values.get(briefKey)).toContain('確認する'))
  } finally {
    life.abort()
  }
})

it('does not revoke or erase a valid grant from a stale settings view', async () => {
  const chosen = await grant(true, false)
  const kv = { get: async () => '', set: vi.fn(async () => true) }
  const native = dashboardStorage(kv, kv, kv, {
    request: (_name: string, work: () => Promise<void>) => work(),
  } as LockManager)
  const verified = vi.fn(async () => false)
  const life = new AbortController()
  try {
    const revoke = vi.spyOn(native, 'clear')
    const warn = vi.fn()
    watchDashboard(db, native, chosen.origin, () => settings, verified, life.signal, warn)
    await vi.waitFor(() => expect(verified).toHaveBeenCalled())
    warn.mockClear()
    await db.tasks.clear()
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('stale'))
    expect(revoke).not.toHaveBeenCalled()
    expect(await db.dashboard.get('current')).toEqual(chosen)
    expect(kv.set).not.toHaveBeenCalled()
  } finally {
    life.abort()
  }
})
