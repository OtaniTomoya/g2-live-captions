import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { googleTasksClient } from '../calendar-connection'
import { abandonGoogleCreation, canCreateGoogleTask, googleCreation } from '../google-task-create'
import { googleTaskItems, type Item } from '../google-task-items'
import { googleListName } from '../google-task-lists'
import type { Selection } from '../task-links'
import { compareLinkedTask, taskObservation, validSharedTask } from '../task-sync'
import { compareTasks, type TaskRow } from '../tasks'
import { abandonTodoistCreation, canCreateTodoistTask, todoistCreation, todoistExclusion } from '../todoist-create'
import { todoistItems } from '../todoist-projects'
import { Hint } from './common'
import { useData, useEnv } from './env'
import { useRecords } from './people'
import { Summary } from './task-inbox'
import { useExport } from './use-export'

type Page = Exclude<Awaited<ReturnType<ReturnType<typeof googleTaskItems>['load']>>, { error: string }>
type Option = { row: TaskRow; item?: Item }
type Batch = {
  title: string
  target: Selection
  options: Option[]
  excluded?: { length: number; format: number; unsafe: number }
  next?: Page['next']
  unsupported?: number
  incomplete?: boolean
  offset: number
}
export function TaskOutbox({
  service = 'google',
  generation,
  pending,
  close,
}: {
  service?: 'google' | 'todoist'
  generation: string
  pending: string | undefined
  close: () => void
}) {
  const { store, overlays } = useEnv()
  const { db } = store
  const { settings } = useData()
  const start = useRef(settings)
  const { active, signal, anchor, lock } = useExport(settings, close, () => {})
  useLayoutEffect(() => {
    if (settings !== start.current) lock()
  }, [settings])
  const [batch, set] = useState<Batch>()
  const [choice, choose] = useState<number>()
  const [busy, wait] = useState(false)
  const [message, say] = useState('')
  const running = useRef(false)
  const todoist = service === 'todoist'
  const provider = todoist ? 'Todoist' : 'Google'
  const client = todoist ? undefined : googleTasksClient(store)
  const local = useRecords(
    async () => {
      const target = await db.taskSelections.get(service)
      if (!target?.pending || target.generation !== generation) return null
      const { id, local, revision } = target.pending
      const row = await db.tasks.get(local)
      const value = taskObservation(row)
      if (!row || row.revision !== revision || typeof value === 'string' || !validSharedTask(value, settings))
        return { id }
      return { id, row }
    },
    undefined,
    true,
  )
  const current = pending && local.value?.id === pending ? local.value : undefined
  const verify = async () =>
    active() &&
    !settings.privateMode &&
    (todoist
      ? await store.verifyTodoist(settings)
      : !!settings.googleTasks && (await store.verifyCalendar(settings.googleTasks, 'googleTasks'))) &&
    active()
  async function selection() {
    if (!(await verify())) throw Error()
    const target = await db.taskSelections.get(service)
    if (
      !active() ||
      !target ||
      target.account !== (todoist ? settings.todoist : settings.googleTasks)?.generation ||
      target.generation !== generation ||
      target.pending?.id !== pending
    )
      throw Error()
    return target
  }
  async function access() {
    const target = await selection()
    const token = client ? await client.token(signal) : settings.todoist?.apiKey
    if (!token) throw Error()
    await selection()
    const source = {
      token,
      signal,
      settings,
      account: target.account,
      current: () => active() && (!client || client.validAccess(token)),
      verifyTodoist: store.verifyTodoist,
    }
    if (todoist) {
      const reader = todoistItems(source, target, () => db.taskSelections.get('todoist'))
      const title = await reader.personal()
      await selection()
      return { target, source, title, reader }
    }
    const name = await googleListName(source, target.list)
    if ('error' in name) {
      if (name.error === 'access') client?.rejectAccess()
      throw Error()
    }
    return { target, source, title: name.title }
  }
  async function run(job: () => Promise<void>) {
    if (running.current || !active()) return
    running.current = true
    wait(true)
    say('')
    try {
      await job()
    } catch {
      if (active()) {
        set(undefined)
        choose(undefined)
        say('処理を確認できませんでした。連携状態と送信結果を確認してください。')
      }
    } finally {
      running.current = false
      if (active()) wait(false)
    }
  }
  async function load(previous?: Batch) {
    choose(undefined)
    set(undefined)
    const { source, target, title, reader } = await access()
    const live = source.current
    const eligible = (row: TaskRow) => (todoist ? canCreateTodoistTask(source, row) : canCreateGoogleTask(source, row))
    if (!target.pending) {
      const unavailable = new Set(await db.taskLinks.toCollection().primaryKeys())
      for (const row of await db.taskSelections.toArray()) if (row.pending) unavailable.add(row.pending.local)
      const excluded = { length: 0, format: 0, unsafe: 0 }
      const rows = (await db.tasks.toArray())
        .filter((row) => {
          if (unavailable.has(row.id)) return false
          if (!todoist) return eligible(row)
          const reason = todoistExclusion(source, row)
          if (!reason) return true
          if (reason !== 'inactive') excluded[reason]++
          return false
        })
        .sort(compareTasks)
      await selection()
      if (!live()) throw Error()
      set({
        target,
        title,
        ...(todoist && (excluded.length || excluded.format || excluded.unsafe) ? { excluded } : {}),
        options: rows.map((row) => ({ row })),
        offset: 0,
      })
      return
    }
    const row = await db.tasks.get(target.pending.local)
    if (!row || row.revision !== target.pending.revision || !eligible(row)) {
      say('端末のタスクが変更、削除されたか、表示できません。' + provider + 'で結果を確認してください。')
      return
    }
    const page = await (previous?.next
      ? previous.next(source)
      : reader
        ? reader.candidates()
        : googleTaskItems(source, target.list).load())
    if ('error' in page) {
      if (page.error === 'access') client?.rejectAccess()
      throw Error()
    }
    const used = new Set(
      (await db.taskLinks.where('generation').equals(generation).toArray()).map((link) => link.remote),
    )
    const options = page.items
      .filter(
        (item) =>
          !item.scheduled &&
          !used.has(item.remote) &&
          compareLinkedTask(taskObservation(row), item.value, undefined, settings).kind === 'same',
      )
      .map((item) => ({ row, item }))
    await selection()
    const latest = await db.tasks.get(row.id)
    if (!live() || latest?.revision !== row.revision) throw Error()
    set({
      unsupported: page.unsupported,
      target,
      title,
      options,
      next: page.next,
      incomplete: page.incomplete,
      offset: previous ? previous.offset + previous.options.length : 0,
    })
  }
  async function apply(batch: Batch, option: Option) {
    if (
      !(await overlays.confirm({
        header: pending ? 'この候補と対応付けますか？' : provider + 'に1件作成しますか？',
        message: pending
          ? provider +
            'で繰り返しのない単独のタスクであることを確認してください。同じ内容の別のタスクと区別できない場合は中止してください。'
          : todoist
            ? '件名と期限を送ります。同名のプロジェクトがあれば先に名前を変更してください。確認直後に共有が始まると他の人に見える可能性があります。'
            : '表示した件名、期限、完了状態を送ります。同名のリストがある場合は先に名前を変更してください。',
        confirm: pending ? '対応付ける' : '作成する',
        signal,
      }))
    )
      return
    const { source, title } = await access()
    if (title !== batch.title) throw Error()
    const action = todoist
      ? todoistCreation(db, source, batch.target, title)
      : googleCreation({ db, source, verify, rejectAccess: () => client?.rejectAccess() }, batch.target)
    if (pending && option.item) await action.reconcile(pending, option.item)
    else if (!pending && !option.item) await action.create(option.row)
    else throw Error()
    if (active()) {
      set(undefined)
      choose(undefined)
      say(pending ? '対応付けました。' : provider + 'に作成しました。')
    }
  }
  async function abandon(id: string) {
    const target = await selection()
    if (
      !(await overlays.confirm({
        header: '未確認の記録を解除しますか？',
        message:
          provider +
          'で作成済みか、後から作成される可能性があります。再送すると重複します。どちらのタスクも削除しません。',
        confirm: '記録を解除',
        destructive: true,
        signal,
      }))
    )
      return
    await selection()
    await (todoist ? abandonTodoistCreation : abandonGoogleCreation)(db, target, id, settings, active)
    if (active()) {
      set(undefined)
      choose(undefined)
      say('記録を解除しました。再送前に' + provider + 'で確認してください。')
    }
  }
  const shown = batch?.target.pending?.id === pending && (!pending || current?.row) ? batch : undefined
  const selected = choice === undefined ? undefined : shown?.options[choice]
  return (
    <div ref={anchor}>
      <Hint>
        {pending
          ? '送信結果が未確認です。別の画面で送信中の場合は完了を待ってください。自動で再送しません。'
          : '未連携のタスクを1件ずつ送信します。分類と優先度は送りません。'}
      </Hint>
      {todoist && (
        <Hint>
          未連携の未完了タスクが対象です。@ を含む件名や「* 」で始まる件名は送信できません。期限の設定には Todoist Pro
          または Business が必要です。Todoist では Markdown として表示される場合があります。
        </Hint>
      )}
      {pending && local.notice}
      {current &&
        (current.row ? (
          <>
            <Hint>未確認の送信内容</Hint>
            <ion-item>
              <Summary value={taskObservation(current.row)} />
            </ion-item>
            <Hint>
              端末のみ　{current.row.category}
              {current.row.urgent ? '・優先' : '・通常'}
            </Hint>
          </>
        ) : (
          <Hint>端末のタスクが変更、削除されたか、表示できません。{provider}で結果を確認してください。</Hint>
        ))}
      <ion-button disabled={busy} data-testid="out-load" onClick={() => run(() => load())}>
        {pending ? '一致する候補を探す' : '送信先とタスクを確認'}
      </ion-button>
      <ion-button fill="clear" onClick={lock}>
        閉じる
      </ion-button>
      {busy && <Hint>処理中…</Hint>}
      {message && <Hint>{message}</Hint>}
      {shown && (
        <>
          <ion-item>
            <ion-label class="ion-text-wrap">
              送信先　<bdi style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{shown.title}</bdi>
            </ion-label>
          </ion-item>
          {shown.excluded && !selected && (
            <Hint>
              未連携の未完了タスクのうち、件名が長すぎるもの{shown.excluded.length}件、特殊な書式{shown.excluded.format}
              件、安全に送信できない件名や期限{shown.excluded.unsafe}
              件を除外しました。件名は半角・全角を問わず1,024文字までです。絵文字などは2文字以上として数える場合があります。
            </Hint>
          )}
          {!!shown.unsupported && (
            <Hint>
              読み取れない項目が{shown.unsupported}件あります。{provider}で確認してください。
            </Hint>
          )}
          {selected ? (
            <>
              <Hint>
                {pending
                  ? '候補 ' + (shown.offset + (choice ?? 0) + 1) + ' と端末の内容が一致します。'
                  : '送信する内容'}
              </Hint>
              <ion-item>
                <Summary value={taskObservation(selected.row)} />
              </ion-item>
              <ion-button disabled={busy} data-testid="out-confirm" onClick={() => run(() => apply(shown, selected))}>
                {pending ? '対応付けを確認' : '送信を確認'}
              </ion-button>
              <ion-button disabled={busy} fill="clear" onClick={() => choose(undefined)}>
                戻る
              </ion-button>
            </>
          ) : (
            <>
              {!shown.options.length && (
                <Hint>{pending ? 'このページに一致する候補はありません。' : '送信できるタスクがありません。'}</Hint>
              )}
              {shown.options.map(({ row }, index) => (
                <ion-item
                  button
                  disabled={busy}
                  data-testid={'out-row-' + index}
                  key={index}
                  onClick={() => choose(index)}
                >
                  <ion-note slot="start">
                    {pending ? '候補 ' + (shown.offset + index + 1) : row.category + (row.urgent ? '・優先' : '')}
                  </ion-note>
                  <Summary value={taskObservation(row)} />
                </ion-item>
              ))}
              {shown.next && (
                <ion-button disabled={busy} data-testid="out-next" onClick={() => run(() => load(shown))}>
                  次のページ
                </ion-button>
              )}
              {shown.incomplete && <Hint>取得上限に達しました。{provider}で確認してください。</Hint>}
            </>
          )}
        </>
      )}
      {pending && (
        <ion-button
          disabled={busy}
          data-testid="out-abandon"
          color="danger"
          onClick={() => run(() => abandon(pending))}
        >
          未確認の記録を解除
        </ion-button>
      )}
    </div>
  )
}
