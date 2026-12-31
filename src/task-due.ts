import { liveQuery } from 'dexie'
import { type AppDB, localDay } from './db'
import type { TaskRow } from './tasks'
import type { Env } from './ui/env'

type Channel = 'phoneDay' | 'lensDay'
function pending(row: TaskRow, day: string, channel: Channel) {
  return row.dueNotice === true && row.status === 'open' && row.due === day && (!row[channel] || row[channel] < day)
}
async function due(db: AppDB, day: string) {
  if (await db.deletion.get('all')) return []
  return db.tasks
    .where('due')
    .equals(day)
    .filter((t) => t.dueNotice === true && t.status === 'open')
    .toArray()
}
const ids = (rows: TaskRow[], day: string, channel: Channel) =>
  rows.filter((r) => pending(r, day, channel)).map((r) => r.id)
export function claimDue(db: AppDB, day: string, channel: Channel, expected: string[], active: () => boolean) {
  return db.transaction('rw', db.tasks, db.deletion, async () => {
    const fresh = ids(await due(db, day), day, channel)
    if (
      !fresh.length ||
      JSON.stringify(fresh) !== JSON.stringify(expected) ||
      !active() ||
      localDay(Date.now()) !== day
    )
      return false
    await db.tasks
      .where('id')
      .anyOf(fresh)
      .modify({ [channel]: day })
    if (!active() || localDay(Date.now()) !== day) throw Error('notice expired')
    return true
  })
}
export function watchDue(env: Env, refresh: () => void, display: (id?: string, label?: string) => boolean) {
  const { store, overlays, controller } = env
  const db = store.db
  let day = ''
  let sub: { unsubscribe(): void } | undefined
  let retry = false
  let lens: string[] = []
  let phone: string[] = []
  let visible = !document.hidden
  let generation = 0
  const saving = new Set<Channel>()
  let warned = false
  const active = () =>
    visible &&
    !document.hidden &&
    store.active() &&
    !store.get().settings.privateMode &&
    !controller.playbackSignal?.aborted
  function failure() {
    if (active() && !warned) {
      warned = true
      overlays.toast('期限通知の記録を確認できません。再試行します。', 'danger')
    }
  }
  function claim(channel: Channel, keys: string[]) {
    if (saving.has(channel)) return
    const epoch = generation
    const current = () => active() && generation === epoch
    saving.add(channel)
    void claimDue(db, day, channel, keys, current)
      .then((ok) => {
        if (ok && current()) {
          warned = false
          if (channel === 'phoneDay')
            overlays.toast('今日が期限のやることがあります。「今日」で確認してください。', 'medium', 'middle')
        }
      })
      .catch(() => {
        if (current()) failure()
      })
      .finally(() => saving.delete(channel))
  }
  function read() {
    sub?.unsubscribe()
    const epoch = ++generation
    day = localDay(Date.now())
    const date = day
    retry = false
    lens = []
    phone = []
    if (!visible) return
    sub = liveQuery(() => db.transaction('r', db.tasks, db.deletion, () => due(db, date))).subscribe({
      next: (rows) => {
        if (epoch !== generation) return
        lens = ids(rows, date, 'lensDay')
        phone = ids(rows, date, 'phoneDay')
        refresh()
      },
      error: () => {
        if (epoch === generation) {
          retry = true
          lens = []
          phone = []
          failure()
          refresh()
        }
      },
    })
  }
  const interval = window.setInterval(() => {
    if (!visible) return
    if (day !== localDay(Date.now()) || retry) read()
    refresh()
  }, 30000)
  return {
    resume() {
      visible = true
      read()
    },
    hide() {
      visible = false
      read()
    },
    dispose() {
      window.clearInterval(interval)
      visible = false
      read()
    },
    tick(free: boolean) {
      if (!active() || day !== localDay(Date.now())) return false
      if (phone.length) claim('phoneDay', phone)
      if (!free || !lens.length) return false
      if (display(JSON.stringify([day, ...lens]), '今日が期限のやることあり')) claim('lensDay', lens)
      return true
    },
  }
}
