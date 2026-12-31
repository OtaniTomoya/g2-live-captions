import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { watchDashboard } from '../src/dashboard-refresh'
import type { DashboardStorage } from '../src/dashboard-storage'
import { AppDB } from '../src/db'

it.each(['midnight', 'lock'])('rechecks calendar after %s', async (kind) => {
  const db = new AppDB(crypto.randomUUID())
  const key = '1-2-3-4'
  const bound = {
    ...SettingsSchema.parse(DEFAULT_SETTINGS),
    calendar: { generation: key, origin: 'https://example.invalid', envelope: 'dummy' },
  }
  const clock = vi.spyOn(Date, 'now').mockReturnValue(+new Date(2026, 11, 31, 18, 30))
  const start = Date.now() + 60000
  let next: number | null = kind === 'lock' ? start : null
  let emit = () => {}
  const agenda = {
    subscribe: (fn: () => void) => {
      emit = fn
      return () => {
        emit = () => {}
      }
    },
    dashboardStart: () => next,
  }
  const signal = new AbortController()
  const writes: string[] = []
  let blocked = false
  let release!: () => void
  const lock = new Promise<void>((resolve) => {
    release = resolve
  })
  const native: DashboardStorage = {
    clear: vi.fn(),
    recover: vi.fn(),
    publish: async (snapshot) => {
      if (kind === 'lock' && writes.length === 1) {
        blocked = true
        await lock
      }
      writes.push(await snapshot())
    },
  }
  try {
    await db.dashboard.put({
      id: 'current',
      state: 'active',
      generation: crypto.randomUUID(),
      tasks: false,
      recap: false,
      origin: 'https://widget.invalid',
      calendar: key,
    })
    watchDashboard(
      db,
      native,
      'https://widget.invalid',
      () => bound,
      async () => true,
      signal.signal,
      vi.fn(),
      agenda,
    )
    await vi.waitFor(() => expect(writes).toHaveLength(1))
    if (kind === 'lock') {
      next = null
      emit()
      expect(blocked).toBe(true)
      next = start
      emit()
      release()
      await vi.waitFor(() => expect(writes.length).toBeGreaterThanOrEqual(2))
      clock.mockReturnValue(start)
      next = null
      emit()
      await vi.waitFor(() => expect(writes.at(-1)).toContain('未表示'))
    } else {
      clock.mockReturnValue(+new Date(2027, 0, 1))
      emit()
      await vi.waitFor(() => expect(writes.at(-1)).toContain('2027/01/01'))
    }
  } finally {
    release()
    clock.mockRestore()
    signal.abort()
    await db.delete()
  }
})
