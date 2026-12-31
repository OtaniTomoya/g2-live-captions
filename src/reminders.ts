import { liveQuery } from 'dexie'
import { z } from 'zod'
import { calendarClient } from './calendar-connection'
import { newResetId } from './config'
import type { AppDB } from './db'
import { sanitizeGlyphs, unsafeTranscript, withoutWebLinks } from './glasses/text'
import { type Booking, booking, pendingMail } from './reminder-mail'
import { watchDue } from './task-due'
import { type Result, TaskExpired } from './tasks'
import type { Env } from './ui/env'

export type Reminder = { id: string; at: number; title: string; shown?: boolean; mail?: Booking }
const local = z.iso.datetime({ local: true, precision: -1 })
export function reminderTime(v: string) {
  if (v.length !== 16 || !local.safeParse(v).success) return
  const date = new Date(v)
  if (new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16) === v)
    return date.getTime()
}
export function reminderTitle(env: Env, raw: string) {
  const title = sanitizeGlyphs(raw).replace(/\s+/g, ' ').trim()
  // Treat 。 as Japanese punctuation except before standalone ASCII domain
  // suffixes and common Japanese IDN suffixes. A digit and dot may start a list.
  const safe = (s: string) =>
    !/(?:\/\/|(?:^|[^a-z])(?:tel|sms|mailto|data|javascript|file|https?|ftp|geo):|\p{L}\.\p{L}|\d\.(?:[a-z]|\d+\.)|[\p{L}\p{N}]。(?:[a-z]{2,63}(?![\p{L}\p{N}])|(?:テスト|日本|みんな|コム|ネット|ストア)(?!\p{L})))/iu.test(
      s.normalize('NFKC'),
    ) &&
    !unsafeTranscript(s, env.store.get().settings) &&
    !calendarClient(env.store).containsAccess(s) &&
    withoutWebLinks(s, []) === s
  return title && Array.from(raw).length <= 80 && safe(raw) && safe(title) ? title : ''
}
export async function changeReminder(
  env: Env,
  change: { remove: string; revision?: string } | { title: string; at: number },
  active: () => boolean,
): Promise<Result> {
  const db = env.store.db
  return db.transaction('rw', db.reminders, db.deletion, async () => {
    if (await db.deletion.get('all')) return 'changed'
    if ('remove' in change) {
      if ((await db.reminders.get(change.remove))?.mail?.revision !== change.revision) return 'changed'
      await db.reminders.delete(change.remove)
    } else {
      if (
        (await db.reminders.count()) >= 50 ||
        !Number.isSafeInteger(change.at) ||
        change.at <= Date.now() ||
        !reminderTitle(env, change.title)
      )
        return 'changed'
      await db.reminders.add({ ...change, id: newResetId() })
    }
    if (!active() || !env.store.active()) throw new TaskExpired()
    return 'saved'
  })
}
export const reminderRows = (db: AppDB) =>
  liveQuery(() =>
    db
      .transaction('r', db.reminders, db.deletion, async () =>
        (await db.deletion.get('all')) ? [] : db.reminders.orderBy('at').toArray(),
      )
      .catch(() => null),
  )

export function watchReminders(env: Env) {
  const { store, controller, translate, overlays } = env
  const db = store.db
  let timer: ReturnType<typeof setTimeout> | undefined
  let retryRead: ReturnType<typeof setTimeout> | undefined
  let sub: { unsubscribe(): void } | undefined
  let rows: Reminder[] = []
  let hidden = document.hidden
  let saving = false
  let ready = false
  const failures = new Set<'read' | 'write'>()
  const warned = new Set<string>()
  function display(id = '', label = '') {
    const primary = controller.reminder?.(id, label)
    const second = translate?.reminder?.(id, label)
    return !!(primary || second)
  }
  function error(kind: 'read' | 'write') {
    if (!store.active() || hidden || document.hidden) return
    if (!failures.has(kind)) overlays.toast('通知の記録を確認できません。再試行します。', 'danger')
    failures.add(kind)
  }
  const tasks = watchDue(env, tick, display)
  function tick() {
    clearTimeout(timer)
    if (hidden || !store.active()) {
      display()
      return
    }
    const now = Date.now()
    const pending = rows.filter((r) => !r.shown)
    const row = pending[0]
    const delay = row ? row.at - now : Infinity
    if (tasks.tick(ready && (!row || delay > 0))) {
      timer = setTimeout(tick, 500)
      return
    }
    if (!row || delay > 0 || store.get().settings.privateMode) {
      display()
      if (row) timer = setTimeout(tick, delay > 0 ? Math.min(delay, 30000) : 30000)
      return
    }
    const title = reminderTitle(env, row.title) || 'スマホで確認'
    const due = pending.filter((r) => r.at <= now && !warned.has(r.id))
    if (due.length) {
      for (const r of due) warned.add(r.id)
      overlays.toast(
        due.length === 1
          ? '通知　' + (reminderTitle(env, due[0]!.title) || 'スマホで確認')
          : '通知が' + due.length + '件あります。「今日」で確認してください。',
        'medium',
      )
    }
    const time = new Date(row.at).toTimeString().slice(0, 5)
    if (display(row.id, '通知 ' + time + '　' + title) && !saving) {
      saving = true
      void db.reminders
        .update(row.id, { shown: true })
        .then(
          () => {
            failures.delete('write')
          },
          () => error('write'),
        )
        .finally(() => {
          saving = false
        })
    }
    timer = setTimeout(tick, failures.has('write') ? 5000 : 500)
  }
  const tried = new Set<string>()
  function suppress(row: Reminder) {
    const m = row.mail
    if (
      !row.shown ||
      !m ||
      !pendingMail(m) ||
      m.state === 'cancelling' ||
      tried.has(m.id) ||
      m.generation !== store.get().settings.mail?.generation
    )
      return
    tried.add(m.id)
    void booking(env, row, 'cancel', () => store.active())
      .catch(() => undefined)
      .then((result) => {
        if (!result && store.active())
          overlays.toast('通知メールの取消を確認できません。「今日」で確認してください。', 'danger')
      })
  }
  function read() {
    ready = false
    clearTimeout(retryRead)
    sub?.unsubscribe()
    if (hidden || !store.active()) return
    const retry = () => {
      if (hidden || !store.active()) return
      ready = false
      rows = []
      display()
      error('read')
      clearTimeout(timer)
      retryRead = setTimeout(read, 5000)
    }
    sub = reminderRows(db).subscribe({
      next(value) {
        if (!value) return retry()
        ready = true
        failures.delete('read')
        for (const id of warned) if (!value.some((r) => r.id === id)) warned.delete(id)
        for (const id of tried) if (!value.some((r) => r.mail?.id === id)) tried.delete(id)
        for (const row of value) suppress(row)
        rows = value
        tick()
      },
      error: retry,
    })
  }
  function hide() {
    hidden = true
    clearTimeout(retryRead)
    tasks.hide()
    sub?.unsubscribe()
    rows = []
    tick()
  }
  function refresh() {
    if (document.hidden) return hide()
    hidden = false
    tasks.resume()
    read()
  }
  const unsubscribe = store.subscribe(() => {
    tick()
  })

  document.addEventListener('visibilitychange', refresh)
  window.addEventListener('pagehide', hide)
  window.addEventListener('pageshow', refresh)
  refresh()
  return () => {
    unsubscribe()
    tasks.dispose()
    document.removeEventListener('visibilitychange', refresh)
    window.removeEventListener('pagehide', hide)
    window.removeEventListener('pageshow', refresh)
    hide()
  }
}
