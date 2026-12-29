import { liveQuery } from 'dexie'
import { googleTasksClient } from './calendar-connection'
import { googleTaskAccountCurrent } from './google-task-account'
import type { TaskAccess } from './lifecycle/task-columns'
import type { Env } from './ui/env'

export function taskLens() {
  let store: Env['store'] | undefined
  function available() {
    const settings = store?.get().settings
    return !!store?.active() && !globalThis.document?.hidden && !!settings?.googleTasks && !settings.privateMode
  }
  function open(invalidate: () => void): TaskAccess | undefined {
    const screen = store
    if (!screen || !available()) return
    const settings = screen.get().settings
    const account = settings.googleTasks!.generation
    const client = googleTasksClient(screen)
    const job = new AbortController()
    const signal = job.signal
    const active = () =>
      !signal.aborted &&
      screen === store &&
      available() &&
      settings === screen.get().settings &&
      settings.googleTasks?.generation === account
    function stop() {
      if (signal.aborted) return
      job.abort()
      invalidate()
    }
    const check = () => {
      if (!active()) stop()
    }
    const off = screen.subscribe(check)
    const sub = liveQuery(() => googleTaskAccountCurrent(screen.db, account)).subscribe({
      next: (ok) => {
        if (!ok) stop()
      },
      error: stop,
    })
    signal.addEventListener(
      'abort',
      () => {
        off()
        sub.unsubscribe()
      },
      { once: true },
    )
    client.signal.addEventListener('abort', stop, { signal })
    client.stopping.addEventListener('stop', stop, { signal })
    globalThis.document?.addEventListener('visibilitychange', check, { signal })
    globalThis.window?.addEventListener('pagehide', stop, { signal })
    return {
      close: () => job.abort(),
      reject: () => client.rejectAccess(),
      async read(requestSignal: AbortSignal) {
        const pending = AbortSignal.any([signal, requestSignal])
        if (!active()) throw Error()
        const token = await client.token(pending)
        const current = () => !pending.aborted && active() && client.validAccess(token)
        if (
          !current() ||
          !settings.googleTasks ||
          !(await screen.verifyCalendar(settings.googleTasks, 'googleTasks')) ||
          !current()
        )
          throw Error()
        return { token, current, account, settings, signal }
      },
    }
  }
  return {
    available,
    open,
    bind: (value: Env['store']) => {
      store = value
    },
  }
}
export type TaskLens = ReturnType<typeof taskLens>
