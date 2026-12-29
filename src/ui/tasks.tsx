import { liveQuery } from 'dexie'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { mailRecord } from '../config'
import { localDay, type MinuteRow, nextMidnight } from '../db'
import { reminderOrigin } from '../providers'
import { booking, eraseMail, mailId, mailLabels, pendingMail, stopMail } from '../reminder-mail'
import { changeReminder, type Reminder, reminderRows, reminderTime, reminderTitle } from '../reminders'
import {
  categories,
  changeAction,
  changeTask,
  compareTasks,
  createTask,
  type Operation,
  type Result,
  statusText,
  TaskExpired,
  type TaskFields,
  type TaskRow,
  taskFields,
} from '../tasks'
import { MeetingBrief, TodayAgenda } from './agenda'
import { evChecked, evValue, Hint, Page, WarnCard } from './common'
import { DailyBrief } from './daily'
import { EditorVoice } from './dictation'
import { useData, useEnv } from './env'
import { inTransition } from './nav'
import { useRetentionHold } from './retention'

const expired = '画面が切り替わったため保存できませんでした。'
export function useTaskVisibility() {
  const { taskScreen: screen, store, overlays } = useEnv()
  useLayoutEffect(() => {
    const hide = () => {
      if (!screen.hidden) screen.generation++
      screen.hidden = true
    }
    const refresh = () => {
      if (document.hidden) return hide()
      screen.hidden = false
      const count = screen.missed
      screen.missed = 0
      if (count && store.active())
        overlays.toast(
          count === 1 ? expired : `画面が切り替わったため、変更を${count}件保存できませんでした。`,
          'danger',
        )
    }
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('pagehide', hide)
    window.addEventListener('pageshow', refresh)
    return () => {
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('pagehide', hide)
      window.removeEventListener('pageshow', refresh)
    }
  }, [screen, store, overlays])
}
export function useWrite(failure = 'やることを保存できませんでした。') {
  const { store, overlays, nav, taskScreen: screen } = useEnv()
  const mounted = useRef(true)
  const lock = useRef(false)
  const [busy, setBusy] = useState(false)
  useLayoutEffect(
    () => () => {
      mounted.current = false
    },
    [],
  )
  const active = () => mounted.current && store.active()
  async function run(event: Event, write: (active: () => boolean) => Promise<Result | null>, done?: () => void) {
    const page = (event.currentTarget as HTMLElement).closest<HTMLElement>('.ion-page')
    if (lock.current || !active()) return
    const tab = page?.closest<HTMLElement>('ion-tab')
    const origin = tab?.dataset.tab
    const tabs = tab?.closest('ion-tabs')
    const generation = screen.generation
    const notifyExpired = () => {
      if (screen.hidden || document.hidden) screen.missed++
      else overlays.toast(expired, 'danger')
    }
    const visible = () =>
      active() &&
      !!page?.isConnected &&
      nav.current() === origin &&
      !document.hidden &&
      !screen.hidden &&
      generation === screen.generation &&
      !page.closest('[hidden], .ion-page-hidden, .ion-page-invisible, .tab-hidden') &&
      tab?.getAttribute('aria-hidden') !== 'true' &&
      !inTransition(page)
    let left = !visible()
    const valid = () => !left && visible()
    const leave = () => {
      left = true
    }
    const switching = (e: Event) => {
      if (e.target === tabs && (e as CustomEvent).detail?.tab !== origin) leave()
    }
    const unsubscribe = nav.subscribe(() => {
      if (nav.current() !== origin) leave()
    })
    tabs?.addEventListener('ionTabsWillChange', switching)
    lock.current = true
    setBusy(true)
    try {
      const result = await write(valid)
      if (!store.active() || !result) return
      if (result === 'expired') return notifyExpired()
      if (result === 'saved') {
        if (active()) done?.()
      } else
        overlays.toast(
          result === 'invalid'
            ? '内容を追加できません。ホームの「やること」で文字を入力して追加してください。'
            : '記録が変更されました。最新の内容を確認してください。',
          'danger',
        )
    } catch (error) {
      if (!store.active()) return
      if (error instanceof TaskExpired) notifyExpired()
      else overlays.toast(failure, 'danger')
    } finally {
      unsubscribe()
      tabs?.removeEventListener('ionTabsWillChange', switching)
      lock.current = false
      if (active()) setBusy(false)
    }
  }
  return { busy, run }
}
export function ActionControls({ minute, task }: { minute?: MinuteRow | undefined; task?: TaskRow | undefined }) {
  const { store, overlays } = useEnv()
  const { busy, run } = useWrite()
  const status = task?.status ?? minute?.status ?? 'open'
  const dismissed = status === 'dismissed' || status === 'dismissedDone'
  function button(op: Operation | 'promote' | 'remove', text: string) {
    return (
      <ion-button
        fill="clear"
        size="small"
        data-action={op}
        disabled={busy}
        onClick={(event: Event) =>
          void run(event, async (active) => {
            if (task && op !== 'promote') {
              if (
                op === 'remove' &&
                !(await overlays.confirm({
                  header: 'やることを削除',
                  message:
                    (task.minuteId !== undefined
                      ? '一覧から削除します。議事録の原文と完了・対象外の状態は残ります。編集した内容と期限は失われます。'
                      : 'このやることを削除します。元に戻せません。') +
                    '連携中の場合は未確認の操作記録も消えます。サーバーへの操作は取り消されません。',
                  confirm: '削除',
                  destructive: true,
                }))
              )
                return null
              return changeTask(store.db, task, op, active)
            }
            if (minute?.id !== undefined && op !== 'remove')
              return changeAction(
                store.db,
                { minuteId: minute.id, sessionId: minute.sessionId, revision: minute.revision ?? 0 },
                op,
                active,
              )
            return 'changed'
          })
        }
      >
        {text}
      </ion-button>
    )
  }
  return (
    <div>
      <p>
        {statusText[status]}
        {minute && task ? ' ・ やることに追加済み' : ''}
      </p>
      {minute && task && task.title !== minute.text && (
        <p style={{ overflowWrap: 'anywhere' }}>やること ・ {task.title}</p>
      )}
      {dismissed ? (
        button('restore', '復元')
      ) : (
        <>
          {status === 'done' ? button('reopen', '未完了に戻す') : button('done', '完了')}
          {button('dismiss', '対象外')}
        </>
      )}
      {!task && button('promote', 'やることに追加')}
      {!minute && button('remove', '削除')}
    </div>
  )
}
export function useToday() {
  const { nav, stackTab } = useEnv()
  const [today, setToday] = useState(() => localDay(Date.now()))
  useLayoutEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let hidden = false
    function refresh() {
      clearTimeout(timer)
      if (hidden || document.hidden || nav.current() !== stackTab) return
      const now = Date.now()
      setToday(localDay(now))
      timer = setTimeout(refresh, nextMidnight(now) - now)
    }
    function hide() {
      hidden = true
      clearTimeout(timer)
    }
    function show() {
      hidden = false
      refresh()
    }
    const off = nav.subscribe(refresh)
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('pagehide', hide)
    window.addEventListener('pageshow', show)
    refresh()
    return () => {
      off()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('pageshow', show)
      window.removeEventListener('pagehide', hide)
    }
  }, [nav])
  return today
}
function Editor({
  task,
  latest,
  problem,
  close,
}: {
  task: TaskRow | undefined
  latest: TaskRow | undefined
  problem: import('preact').ComponentChildren
  close: (saved: boolean) => void
}) {
  const [base, rebase] = useState(task)
  useRetentionHold(task?.sessionId)
  const conflict =
    base &&
    latest &&
    (base.title !== latest.title ||
      base.urgent !== latest.urgent ||
      base.category !== latest.category ||
      base.due !== latest.due)

  const { store } = useEnv()
  const [fields, set] = useState<TaskFields>(task ?? { title: '', category: '個人', urgent: false, due: null })
  const { busy, run } = useWrite()
  const [touched, touch] = useState(false)
  const [voiceBusy, setVoiceBusy] = useState(false)
  const voiceLock = useRef(false)
  const valid = taskFields.safeParse(fields).success
  if (problem) return <>{problem}</>
  if (task && !latest) return null
  return (
    <ion-list inset={true}>
      {conflict && (
        <WarnCard
          action={
            <ion-button
              disabled={busy}
              onClick={() => {
                rebase(latest)
                set(latest)
              }}
            >
              読み直す
            </ion-button>
          }
        >
          別の画面で編集されました。読み直すと下書きは失われます。
        </WarnCard>
      )}
      <ion-item>
        <ion-input
          label="やること"
          labelPlacement="stacked"
          data-testid="task-title"
          value={fields.title}
          disabled={busy}
          onionInput={(e: Event) => {
            touch(true)
            set({ ...fields, title: evValue(e) })
          }}
        />
      </ion-item>
      <EditorVoice
        field="task"
        disabled={busy || !!conflict}
        listening={(value) => {
          voiceLock.current = value
          setVoiceBusy(value)
        }}
        useText={(title) => {
          touch(true)
          set((current) => ({ ...current, title }))
        }}
      />
      <ion-item>
        <ion-select
          label="分類"
          interface="popover"
          value={fields.category}
          disabled={busy}
          onionChange={(e: Event) => set({ ...fields, category: evValue(e) as TaskFields['category'] })}
        >
          {categories.map((c) => (
            <ion-select-option key={c} value={c}>
              {c}
            </ion-select-option>
          ))}
        </ion-select>
      </ion-item>
      <ion-item>
        <ion-toggle
          checked={fields.urgent}
          disabled={busy}
          onionChange={(e: Event) => set({ ...fields, urgent: evChecked(e) })}
        >
          急ぎ
        </ion-toggle>
      </ion-item>
      <ion-item>
        <ion-label>期限（任意）</ion-label>
        <input
          aria-label="期限"
          type="date"
          style={{ color: 'inherit', background: 'transparent', font: 'inherit', border: 'none', minWidth: 0 }}
          value={fields.due ?? ''}
          disabled={busy}
          onInput={(e) => set({ ...fields, due: e.currentTarget.value || null })}
        />
      </ion-item>
      {touched && !valid && <Hint>やることは改行を含めず1〜2,000文字で入力してください。期限は省略できます。</Hint>}
      <ion-button fill="clear" disabled={busy} onClick={() => close(false)}>
        キャンセル
      </ion-button>
      <ion-button
        data-testid="save-task"
        disabled={!valid || busy || !!conflict || voiceBusy}
        onClick={(event: Event) => {
          if (!valid || busy || conflict || voiceLock.current) return
          void run(
            event,
            (active) => (latest ? changeTask(store.db, latest, fields, active) : createTask(store.db, fields, active)),
            () => close(true),
          )
        }}
      >
        保存
      </ion-button>
    </ion-list>
  )
}
function useBriefTasks() {
  const { store } = useEnv()
  const [items, setItems] = useState<TaskRow[] | null>()
  const [attempt, retry] = useState(0)
  useLayoutEffect(() => {
    setItems(undefined)
    const sub = liveQuery(() => store.db.tasks.toArray().catch(() => null)).subscribe({
      next: (rows) => setItems(rows?.sort(compareTasks) ?? null),
      error: () => setItems(null),
    })
    return () => sub.unsubscribe()
  }, [store, attempt])
  return { items, attempt, retry }
}
export function HomeBrief({ today }: { today: string }) {
  const { store } = useEnv()
  const [failed, setFailed] = useState(false)
  const [hidden, hide] = useState(true)
  useLayoutEffect(() => {
    let active = true
    void store.db.briefPreferences.get('home').then(
      (row) => {
        if (active) hide(row?.day === today)
      },
      () => {
        if (active) {
          hide(false)
          setFailed(true)
        }
      },
    )
    return () => {
      active = false
    }
  }, [store, today])
  async function dismiss() {
    const db = store.db
    try {
      await db.transaction('rw', db.briefPreferences, db.deletion, async () => {
        if (!store.active() || (await db.deletion.get('all'))) throw new Error()
        await db.briefPreferences.put({ id: 'home', day: today })
      })
      hide(true)
    } catch {
      setFailed(true)
    }
  }
  if (hidden) return null
  return <VisibleBrief today={today} dismiss={dismiss} failed={failed} />
}
function VisibleBrief({ today, dismiss, failed }: { today: string; dismiss: () => void; failed: boolean }) {
  const { items } = useBriefTasks()
  return <DailyBrief home={{ dismiss, failed }} items={items} today={today} />
}
export function TasksPage({ root = false }: { root?: boolean } = {}) {
  const { agenda } = useEnv()
  const today = useToday()
  const [all, showAll] = useState(false)
  const { items, attempt, retry } = useBriefTasks()
  const [editing, edit] = useState<TaskRow | 'new' | null>(null)
  useLayoutEffect(() => {
    if (editing && editing !== 'new' && items && !items.some((t) => t.id === editing.id)) edit(null)
  }, [items, editing])
  function group(name: string, rows: TaskRow[]) {
    if (!rows.length) return null
    return (
      <ion-list inset={true}>
        <ion-list-header>
          {name}（{rows.length}）
        </ion-list-header>
        {rows.map((task) => (
          <ion-item key={task.id}>
            <ion-label style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
              <h2>{task.title}</h2>
              <p>
                {[
                  task.urgent ? '急ぎ' : '',
                  task.category,
                  task.imported ? '取り込み' : '',
                  task.due ?? '期限なし',
                  task.minuteId !== undefined ? '議事録から追加' : '',
                ]
                  .filter(Boolean)
                  .join(' ・ ')}
              </p>
              <ActionControls task={task} />
              <ion-button size="small" fill="clear" data-testid="edit-task" onClick={() => edit(task)}>
                編集
              </ion-button>
            </ion-label>
          </ion-item>
        ))}
      </ion-list>
    )
  }
  const problem =
    items === null ? (
      <WarnCard action={<ion-button onClick={() => retry(attempt + 1)}>再試行</ion-button>}>
        やることを読み込めませんでした。
      </WarnCard>
    ) : !items ? (
      <Hint>読み込んでいます…</Hint>
    ) : null
  const open = items?.filter((t) => t.status === 'open') ?? []
  const due = open.filter((t) => t.due === today)
  const overdue = open.filter((t) => t.due && t.due < today)
  return (
    <Page title={root ? '今日' : 'やること'} large={root} back={!root}>
      {editing ? (
        <Editor
          task={editing === 'new' ? undefined : editing}
          latest={editing === 'new' ? undefined : items?.find((t) => t.id === editing.id)}
          problem={problem}
          close={(saved) => {
            edit(null)
            if (saved) showAll(true)
          }}
        />
      ) : (
        <>
          {root && <DailyBrief key={today} today={today} items={items} />}
          {root && agenda && <MeetingBrief agenda={agenda} />}
          {root && <Reminders />}
          {root && agenda && <TodayAgenda agenda={agenda} />}
          <ion-list inset={true}>
            <ion-item button={true} detail={false} data-testid="add-task" onClick={() => edit('new')}>
              やることを追加
            </ion-item>
          </ion-list>
          <ion-segment
            data-testid="task-filter"
            value={all ? 'all' : 'today'}
            onionChange={(e: Event) => showAll(evValue(e) === 'all')}
          >
            <ion-segment-button value="today">今日</ion-segment-button>
            <ion-segment-button value="all">すべて</ion-segment-button>
          </ion-segment>
          {problem || !items ? (
            problem
          ) : all ? (
            <>
              {group('未完了', open)}
              {group(
                '完了済み',
                items.filter((t) => t.status === 'done'),
              )}
              {group(
                '対象外',
                items.filter((t) => t.status.startsWith('dismissed')),
              )}
              {!items.length && <Hint>やることはありません。</Hint>}
            </>
          ) : (
            <>
              {group('期限切れ', overdue)}
              {group('今日が期限', due)}
              {!due.length && !overdue.length && <Hint>今日までに期限を迎えるやることはありません。</Hint>}
            </>
          )}
        </>
      )}
    </Page>
  )
}

function Reminders() {
  const env = useEnv()
  const { store } = env
  const { settings } = useData()
  const [secret, key] = useState('')
  const origin = env.controller.demo ? undefined : reminderOrigin()
  const connection = env.controller.demo ? null : settings.mail
  const available = connection && origin === connection.origin
  const [rows, setRows] = useState<Reminder[] | null>()
  const [attempt, retry] = useState(0)
  const [open, edit] = useState(false)
  const [title, setTitle] = useState('')
  const [time, setTime] = useState('')
  const [message, tell] = useState('')
  const { busy, run } = useWrite('通知を保存できませんでした。')
  useLayoutEffect(() => {
    const sub = reminderRows(store.db).subscribe({ next: setRows, error: () => setRows(null) })
    return () => sub.unsubscribe()
  }, [store, attempt])
  if (rows === null)
    return (
      <WarnCard action={<ion-button onClick={() => retry(attempt + 1)}>再試行</ion-button>}>
        通知を読み込めませんでした。
      </WarnCard>
    )
  if (!rows) return null
  const at = reminderTime(time)
  const label = reminderTitle(env, title)
  const format = (t: number) =>
    new Date(t).toLocaleString('ja-JP', {
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'longOffset',
    })
  const mailTitle = (r: Reminder) =>
    reminderTitle(env, r.title) === r.title.replace(/\s+/g, ' ').trim() && !!r.title.trim()
  function operate(row: Reminder, action: 'register' | 'cancel' | 'status') {
    return (e: Event) =>
      void run(e, async (active) => {
        if (
          action === 'register' &&
          !(await env.overlays.confirm({
            header: '本人宛メールも予約しますか',
            message:
              format(row.at) +
              '「' +
              reminderTitle(env, row.title) +
              '」の時刻と内容を ' +
              origin +
              ' に送ります。グラスへの表示を確認して取り消せないと、指定時刻の1分後から本人宛に送信されます。通信切断時やプライベート中も届く場合があります。料金がかかる場合があります。',
            confirm: '予約する',
          }))
        )
          return null
        if (!active() || store.get().settings.mail !== connection || (action === 'register' && !mailTitle(row)))
          return 'changed'
        const state = await booking(env, row, action, () => active() && (action !== 'register' || mailTitle(row)))
        if (active())
          env.overlays.toast(
            state ? mailLabels[state] : 'メールの操作を確認できません。接続とキーを確認してください。',
            state ? 'medium' : 'danger',
          )
        return null
      })
  }
  return (
    <>
      {(origin || connection) && (
        <ion-list inset={true}>
          <ion-list-header>本人宛の通知メール</ion-list-header>
          <ion-item>
            <ion-label style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
              {connection?.origin ?? origin}
              <p>
                {connection
                  ? available
                    ? '通知ごとに予約します。プライベート中も予約済みのメールは届く場合があります。'
                    : 'この接続先は使えません。' + stopMail
                  : '専用キーを端末に保存します。保存だけでは通信しません。'}
              </p>
            </ion-label>
          </ion-item>
          {!connection && (
            <ion-item>
              <ion-input
                type="password"
                autocomplete="off"
                autocapitalize="off"
                autocorrect="off"
                spellcheck={false}
                label="通知専用キー"
                labelPlacement="stacked"
                data-testid="mail-key"
                value={secret}
                disabled={busy}
                onionInput={(e: Event) => key(evValue(e))}
              />
            </ion-item>
          )}
          <ion-item>
            <ion-button
              data-testid="mail-connect"
              disabled={busy}
              onClick={(e: Event) =>
                void run(e, async (active) => {
                  if (
                    connection &&
                    !(await env.overlays.confirm({
                      header: '予約を消去して接続を解除',
                      message: '端末の専用キーを削除します。取消に失敗すると' + stopMail,
                      confirm: '解除する',
                      destructive: true,
                    }))
                  )
                    return null
                  if (env.taskScreen.mailRemoval) {
                    env.overlays.toast('前の接続の解除が終わってから保存してください。', 'medium')
                    return null
                  }
                  const next = connection ? null : { origin, generation: mailId(), apiKey: secret.trim() }
                  const parsed = mailRecord.nullable().safeParse(next)
                  if (!parsed.success) {
                    env.overlays.toast('通知専用キーの形式を確認してください。', 'danger')
                    return null
                  }
                  const saving = store.update((s) => {
                    if (!active() || s.mail !== connection) throw new TaskExpired()
                    return { ...s, mail: parsed.data }
                  })
                  const removal = connection
                    ? saving.then(
                        () => eraseMail(connection, env),
                        () => stopMail,
                      )
                    : undefined
                  if (removal) env.taskScreen.mailRemoval = removal
                  try {
                    await saving
                    key('')
                    const notice = removal ? await removal : '通知専用キーを保存しました。'
                    if (store.active()) env.overlays.toast(notice, 'medium')
                  } finally {
                    if (removal && env.taskScreen.mailRemoval === removal) delete env.taskScreen.mailRemoval
                  }
                  return null
                })
              }
            >
              {connection ? '予約を消去して解除' : '専用キーを保存'}
            </ion-button>
          </ion-item>
        </ion-list>
      )}
      <ion-list inset={true}>
        <ion-list-header>時刻指定の通知（{rows.length}/50）</ion-list-header>
        {rows.map((r) => (
          <div key={r.id}>
            <ion-item>
              <ion-label style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
                <h2>{reminderTitle(env, r.title) || '内容を表示できません'}</h2>
                <p>
                  {format(r.at)} ・ {r.shown ? 'グラスに表示済み' : '表示待ち'}
                </p>
              </ion-label>
              <ion-button
                fill="clear"
                color="danger"
                disabled={busy}
                data-testid="remove-reminder"
                onClick={(e: Event) =>
                  void run(e, async (active) => {
                    if (
                      !(await env.overlays.confirm({
                        header: '通知を削除',
                        message: pendingMail(r.mail)
                          ? 'メールの取消を試みて通知を削除します。送信開始後は取り消せません。'
                          : 'この通知を削除しますか？',
                        confirm: '削除',
                        destructive: true,
                      }))
                    )
                      return null
                    if (!active()) return 'expired'
                    if (pendingMail(r.mail) && available && connection.generation === r.mail?.generation)
                      await booking(env, r, 'cancel', active).catch(() => undefined)
                    const fresh = await store.db.reminders.get(r.id)
                    if (!fresh || !active() || fresh.mail?.id !== r.mail?.id) return 'changed'
                    if (
                      pendingMail(fresh.mail) &&
                      !(await env.overlays.confirm({
                        header: '端末からだけ削除しますか',
                        message: '予約の取消を確認できません。' + stopMail,
                        confirm: '端末から削除',
                        destructive: true,
                      }))
                    )
                      return null
                    return changeReminder(
                      env,
                      { remove: r.id, ...(fresh.mail && { revision: fresh.mail.revision }) },
                      active,
                    )
                  })
                }
              >
                削除
              </ion-button>
            </ion-item>
            {r.mail ? (
              <ion-item>
                <ion-label style={{ whiteSpace: 'normal' }}>
                  メール　{mailLabels[r.mail.state]}
                  {pendingMail(r.mail) &&
                    (available && connection.generation === r.mail.generation ? (
                      <div>
                        <ion-button disabled={busy} data-testid="mail-status" onClick={operate(r, 'status')}>
                          状態確認
                        </ion-button>
                        <ion-button disabled={busy} data-testid="mail-cancel" onClick={operate(r, 'cancel')}>
                          メール取消
                        </ion-button>
                      </div>
                    ) : (
                      <p>以前の接続です。予約が残っている場合は配信元で停止してください。</p>
                    ))}
                </ion-label>
              </ion-item>
            ) : (
              available &&
              !r.shown &&
              r.at > Date.now() && (
                <ion-item>
                  {r.at - Date.now() > 365 * 86400000
                    ? 'メール予約は365日先までです。'
                    : settings.privateMode
                      ? 'プライベート中はメール予約できません。'
                      : mailTitle(r) && (
                          <ion-button disabled={busy} data-testid="mail-register" onClick={operate(r, 'register')}>
                            メールも予約
                          </ion-button>
                        )}
                </ion-item>
              )
            )}
          </div>
        ))}
        {!open ? (
          <ion-item button={true} disabled={rows.length >= 50} data-testid="add-reminder" onClick={() => edit(true)}>
            通知を追加
          </ion-item>
        ) : (
          <>
            <ion-item>
              <ion-input
                label="通知内容（80文字まで）"
                labelPlacement="stacked"
                value={title}
                disabled={busy}
                data-testid="reminder-title"
                onionInput={(e: Event) => setTitle(evValue(e))}
              />
            </ion-item>
            <ion-item>
              <ion-label>日時</ion-label>
              <input
                aria-label="通知日時"
                type="datetime-local"
                style={{ color: 'inherit', background: 'transparent', font: 'inherit', border: 'none', minWidth: 0 }}
                value={time}
                disabled={busy}
                onInput={(e) => {
                  setTime(e.currentTarget.value)
                  tell('')
                }}
              />
            </ion-item>
            <Hint>
              端末の現地時刻で指定します。時計が戻る日に同じ時刻が2回ある場合は早い方に通知します。
              {at !== undefined ? format(at) : ''}
            </Hint>
            {title && !label && <Hint>キーやリンクを含めず、グラスで読める文字を80文字以内で入力してください。</Hint>}
            {time && (!at || at <= Date.now()) && <Hint>有効な未来の日時を指定してください。</Hint>}
            {message && <Hint>{message}</Hint>}
            <ion-button
              fill="clear"
              disabled={busy}
              onClick={() => {
                edit(false)
                setTitle('')
                setTime('')
                tell('')
              }}
            >
              キャンセル
            </ion-button>
            <ion-button
              data-testid="save-reminder"
              disabled={busy || !label || !at || at <= Date.now() || rows.length >= 50}
              onClick={(e: Event) =>
                void run(
                  e,
                  async (active) => {
                    if (!at || at <= Date.now() || at !== reminderTime(time)) {
                      tell('未来の日時を指定し直してください。')
                      return null
                    }
                    return changeReminder(env, { at, title: title.trim() }, active)
                  },
                  () => {
                    edit(false)
                    setTitle('')
                    setTime('')
                    tell('')
                  },
                )
              }
            >
              通知を保存
            </ion-button>
          </>
        )}
      </ion-list>
      {(open || rows.length > 0) && (
        <Hint>
          この端末に削除するまで残ります。アプリを開いているときにスマホとグラスに表示します。表示できなかった通知は次に表示できるときに届きます。
          {settings.privateMode ? 'プライベート中は通知を保留します。' : ''}
        </Hint>
      )}
    </>
  )
}
