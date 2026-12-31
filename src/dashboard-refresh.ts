import { liveQuery } from 'dexie'
import type { Settings } from './config'
import { type DashboardAgenda, dashboardData, publishDashboard } from './dashboard-data'
import {
  type DashboardPermission,
  readDashboard,
  recoverDashboard,
  retryPendingDashboard,
  revokeDashboard,
} from './dashboard-permission'
import type { DashboardStorage } from './dashboard-storage'
import { type AppDB, localDay } from './db'

export function watchDashboard(
  db: AppDB,
  native: DashboardStorage,
  origin: string,
  get: () => Settings,
  verified: (settings: Settings) => Promise<boolean>,
  signal: AbortSignal,
  warn: (reason?: 'stale') => void,
  agenda?: DashboardAgenda,
) {
  const settings = get()
  const current = () => !signal.aborted && settings === get()
  let running = false
  let queued = false
  let last = ''
  const at = Date.now()
  async function update(grant: Extract<DashboardPermission, { state: 'active' }>, key: string) {
    if (!current() || last === key) return
    let stale = false
    try {
      if (grant.origin !== origin) throw Error()
      await publishDashboard(
        db,
        native,
        settings,
        grant,
        current,
        async () => {
          const matches = await verified(settings)
          if (!matches) stale = true
          return matches
        },
        undefined,
        agenda,
      )
      last = key
    } catch {
      last = ''
      if (!current() || queued) return
      if (stale) return warn('stale')
      // A change can abort a staged write before liveQuery delivers the update.
      const fresh = await projection()
      if (!current() || queued) return
      if (fresh?.grant && fresh.grant.generation === grant.generation && key !== publicationKey(fresh)) {
        latest = fresh
        queued = true
        return
      }
      try {
        await revokeDashboard(db, native, grant.generation)
      } catch {}
      if (current()) warn()
    }
  }
  async function drain() {
    if (running) return
    running = true
    try {
      while (current() && queued) {
        queued = false
        const next = latest
        if (next === null) {
          last = ''
          try {
            await recoverDashboard(db, native, origin)
          } catch {}
          if (current()) warn()
        } else if (next?.grant) await update(next.grant, publicationKey(next))
        else last = ''
      }
    } finally {
      running = false
    }
  }
  async function projection() {
    const grant = await readDashboard(db).catch(() => null)
    if (grant === null) return null
    if (grant?.state === 'pending') return { pending: grant.generation }
    if (grant?.state !== 'active') return
    const value =
      grant.origin === origin ? await dashboardData(db, settings, at, grant, false, agenda).catch(() => null) : null
    return { grant, key: grant.generation + value }
  }
  let latest: Awaited<ReturnType<typeof projection>>
  if (!current()) return
  let first = true
  function publicationKey(value: { grant: Extract<DashboardPermission, { state: 'active' }>; key: string }) {
    const id = value.grant.calendar
    if (!id || id !== settings.calendar?.generation) return value.key
    return JSON.stringify([
      value.key,
      agenda?.dashboardStart(id, Date.now()),
      localDay(Date.now()),
      new Date().getTimezoneOffset(),
    ])
  }
  const sub = liveQuery(projection).subscribe({
    next: (value) => {
      const resume = first
      first = false
      if (value && 'pending' in value && value.pending) {
        if (resume && current())
          void retryPendingDashboard(db, native, value.pending).catch(() => {
            if (current()) warn()
          })
        latest = undefined
      } else latest = value
      queued = true
      void drain()
    },
    error: () => {
      if (current()) warn()
    },
  })
  const off = agenda?.subscribe(() => {
    if (!current() || !latest?.grant?.calendar || (!running && last === publicationKey(latest))) return
    queued = true
    void drain()
  })
  signal.addEventListener(
    'abort',
    () => {
      off?.()
      sub.unsubscribe()
    },
    { once: true },
  )
}

import type { AppController } from './ui/controller'

export function bindDashboard(
  controller: AppController,
  get: () => Settings,
  subscribe: (fn: () => void) => () => void,
  start: (signal: AbortSignal) => void,
) {
  let foreground: AbortController | undefined
  let previous: Settings | undefined
  let host: AbortSignal | undefined
  function stop() {
    foreground?.abort()
    foreground = undefined
  }
  let away = false
  function leave() {
    away = true
    stop()
  }
  function enter() {
    away = false
    sync()
  }
  function sync() {
    const current = controller.playbackSignal
    if (away || document.hidden || current?.aborted) return stop()
    if (foreground && previous === get() && host === current) return
    stop()
    host = current
    previous = get()
    foreground = new AbortController()
    host?.addEventListener('abort', stop, { signal: foreground.signal })
    start(foreground.signal)
  }
  const off = subscribe(sync)
  const detach = controller.subscribe(sync)
  window.addEventListener('pagehide', leave)
  window.addEventListener('pageshow', enter)
  document.addEventListener('visibilitychange', sync)
  sync()
  return () => {
    off()
    detach()
    stop()
    window.removeEventListener('pagehide', leave)
    window.removeEventListener('pageshow', enter)
    document.removeEventListener('visibilitychange', sync)
  }
}
