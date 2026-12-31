import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { Agenda } from '../src/agenda'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { dashboardBrief } from '../src/dashboard'

const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const now = +new Date(2026, 11, 31, 18, 30)
const start = now + 60000
const key = '1-2-3-4'
function fixture() {
  const agenda = new Agenda()
  vi.spyOn(agenda, 'generation', 'get').mockReturnValue(key)
  const event = {
    summary: 'private',
    start,
    allDay: false,
    end: start + 100000,
    description: 'secret',
    location: 'hidden',
    attendeeCount: 2,
  }
  vi.spyOn(agenda, 'snapshot').mockReturnValue({
    phase: 'ready',
    now,
    events: [
      { ...event, start: start + 120000 },
      { ...event, start: now + 1000, allDay: true },
      event,
      { ...event, start: now },
    ],
  })
  return agenda
}
it('exposes only the next time in the current grant', () => {
  const agenda = fixture()
  expect(agenda.dashboardStart(key, now)).toBe(start)
  expect(agenda.dashboardStart('4-3-2-1', now)).toBeNull()
  expect(agenda.dashboardStart(key, start)).toBe(start + 120000)
  expect(agenda.dashboardStart(key, start + 120000)).toBeNull()
  expect(agenda.dashboardStart(key, now - 1)).toBeNull()
  expect(agenda.dashboardStart(key, +new Date(2027, 0, 1))).toBeNull()
  const text = dashboardBrief(settings, now, null, undefined, start)
  expect(text.split('\n')).toEqual(['2026/12/31 18:30 時点', '次の予定 18:31'])
  expect(dashboardBrief(settings, now, [], undefined)).not.toContain('予定')
  expect(dashboardBrief(settings, now, null, undefined, null)).not.toContain('18:31')
})

import { briefKey } from '../src/dashboard-package'
import { watchDashboard } from '../src/dashboard-refresh'
import { dashboardStorage } from '../src/dashboard-storage'
import { AppDB } from '../src/db'

it('overwrites an expired local time on resume and responds to agenda changes', async () => {
  const db = new AppDB(crypto.randomUUID())
  const bound = { ...settings, calendar: { generation: key, origin: 'https://example.invalid', envelope: 'dummy' } }
  const values = new Map([[briefKey, 'expired']])
  const kv = {
    get: async (k: string) => values.get(k) ?? '',
    set: async (k: string, v: string) => {
      values.set(k, v)
      return true
    },
  }
  const native = dashboardStorage(kv, kv, kv, {
    request: (_key: string, work: () => Promise<void>) => work(),
  } as LockManager)
  let next: number | null = null
  let emit = () => {}
  const agenda = {
    subscribe: (fn: () => void) => {
      emit = fn
      return () => {
        emit = () => {}
      }
    },
    dashboardStart: vi.fn(() => next),
  }
  const warn = vi.fn()
  const signal = new AbortController()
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
      warn,
      agenda,
    )
    await vi.waitFor(() => expect(values.get(briefKey)).toContain('次の予定 未表示'))
    next = start
    emit()
    await vi.waitFor(() => expect(values.get(briefKey)).toContain('次の予定 18:31'))
    next = null
    emit()
    await vi.waitFor(() => expect(values.get(briefKey)).toContain('次の予定 未表示'))
    expect(warn).not.toHaveBeenCalled()
  } finally {
    signal.abort()
    await db.delete()
  }
})

import { dashboardData } from '../src/dashboard-data'

it.each(['legacy', 'reconnected', 'disconnected', 'tampered'])(
  'does not consult the agenda for %s permission',
  async (kind) => {
    const db = new AppDB(crypto.randomUUID())
    const grant = {
      id: 'current',
      state: 'active',
      generation: crypto.randomUUID(),
      tasks: true,
      recap: false,
      origin: 'https://widget.invalid',
      ...(kind === 'legacy' ? {} : { calendar: key }),
    } as const
    const config = {
      ...settings,
      calendar:
        kind === 'disconnected'
          ? null
          : {
              generation: kind === 'reconnected' ? '5-6-7-8' : key,
              origin: 'https://example.invalid',
              envelope: 'dummy',
            },
    }
    const agenda = fixture()
    const read = vi.spyOn(agenda, 'dashboardStart')
    try {
      await db.dashboard.put(grant)
      if (kind === 'tampered') {
        await expect(dashboardData(db, config, now, { ...grant, calendar: '5-6-7-8' }, false, agenda)).rejects.toThrow()
      } else {
        const text = await dashboardData(db, config, now, grant, false, agenda)
        expect(text).not.toContain('18:31')
        expect(text).toContain('やること')
        if (kind === 'legacy') expect(text).not.toContain('予定')
      }
      expect(read).not.toHaveBeenCalled()
    } finally {
      await db.delete()
    }
  },
)
