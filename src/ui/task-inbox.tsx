import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { caldavTasks } from '../caldav-discovery'
import { googleTasksClient } from '../calendar-connection'
import { googleTaskItems, type Item } from '../google-task-items'
import { reviewChoice } from '../task-choice'
import { reviewImport } from '../task-import'
import type { Selection } from '../task-links'
import type { Observation } from '../task-sync'
import { todoistItems } from '../todoist-projects'
import { Hint } from './common'
import { useData, useEnv } from './env'
import { useExport } from './use-export'

type Reader = ReturnType<typeof googleTaskItems>
type Page = Exclude<Awaited<ReturnType<Reader['load']>>, { error: string }>
type Preview = NonNullable<Awaited<ReturnType<typeof reviewImport>>> & {
  position: number
  completion: { at: string; position: number } | undefined
}
type Batch = { selection: Selection; reader: Parameters<typeof reviewImport>[3]; page: Page }
const labels = {
  pending: '送信結果が未確認です',
  conflict: '変更が競合しています',
  upload: '端末からの送信が必要です',
  createLocal: '端末に追加',
  updateLocal: '端末を更新',
  deleteLocal: '端末から削除',
  same: '一致を記録',
}
export function Summary({ value, completion }: { value: Observation; completion?: Preview['completion'] }) {
  if (typeof value === 'string') return <Hint>{value === 'deleted' ? '削除済み' : '確認できません'}</Hint>
  return (
    <ion-label class="ion-text-wrap">
      <bdi style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{value.title}</bdi>
      <p>
        {value.done ? '完了' : '未完了'}　{value.due ? '期限 ' + value.due : '期限なし'}
      </p>
      {completion && <Completion {...completion} />}
    </ion-label>
  )
}
function completionDate(value: string) {
  return new Intl.DateTimeFormat('ja-JP', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 3,
    timeZoneName: 'shortOffset',
  }).format(new Date(value))
}
function Completion({ at, position }: { at: string; position: number }) {
  return (
    <p>
      ページ内の{position}件目　完了 <time dateTime={at}>{completionDate(at)}</time>
    </p>
  )
}
function CompletionRange({ since, until }: { since: string; until: string }) {
  return (
    <Hint>
      <span data-testid="completion-range">
        完了日時（端末の時刻）
        <br />
        <time dateTime={since}>{completionDate(since)}</time> 以上
        <br />
        <time dateTime={until}>{completionDate(until)}</time> 未満
      </span>
    </Hint>
  )
}
export function TaskInbox({
  generation,
  close,
  service = 'google',
}: {
  service?: 'google' | 'todoist' | 'caldav'
  generation: string
  close: () => void
}) {
  const { store, overlays } = useEnv()
  const { settings } = useData()
  const start = useRef(settings)
  const { active, signal, anchor, lock } = useExport(settings, close, () => {})
  useLayoutEffect(() => {
    if (start.current !== settings) lock()
  }, [settings])
  const caldav = service === 'caldav'
  const todoist = service === 'todoist'
  const provider = caldav ? 'CalDAV' : todoist ? 'Todoist' : 'Google'
  const client = caldav || todoist ? undefined : googleTasksClient(store)
  const [windowEnd, until] = useState<number>()
  const [batch, set] = useState<Batch>()
  const [preview, show] = useState<Preview>()
  const [busy, wait] = useState(false)
  const [message, say] = useState('')
  const running = useRef(false)
  async function selection() {
    const record = caldav ? settings.caldav : todoist ? settings.todoist : settings.googleTasks
    if (
      !active() ||
      settings.privateMode ||
      !record ||
      !(caldav
        ? await store.verifyCaldav(settings)
        : todoist
          ? await store.verifyTodoist(settings)
          : settings.googleTasks && (await store.verifyCalendar(settings.googleTasks, 'googleTasks')))
    )
      throw Error()
    const row = await store.db.taskSelections.get(service)
    if (!active() || !row || row.account !== record.generation || row.generation !== generation) throw Error()
    return row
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
        show(undefined)
        say('反映できませんでした。連携と通信状態を確認し、取得し直してください。')
      }
    } finally {
      running.current = false
      if (active()) wait(false)
    }
  }
  const period = 28 * 86400000
  function interval(end: number) {
    return { since: new Date(end - period).toISOString(), until: new Date(end).toISOString() }
  }
  async function load(previous?: Batch, end = windowEnd) {
    const selected = await selection()
    if (caldav) {
      const review = await reviewChoice(store.db, selected.account, 'caldav')
      if (
        review.generation !== selected.generation ||
        review.list !== selected.list ||
        review.stamp !== selected.importStamp
      )
        throw Error()
      const page = await caldavTasks({ settings, review, active, signal, verify: store.verifyCaldav })
      if (!page.items) throw Error()
      const items = page.items.map(({ remote, version, value }) => ({ remote, version, value, scheduled: false }))
      const reader = {
        service: 'caldav' as const,
        account: selected.account,
        generation: selected.generation,
        list: selected.list,
        async verify(item: Item) {
          const target = page.items.find((entry) => entry.remote === item.remote)
          const result = await target?.verify()
          if (
            !result ||
            item.version !== result.version ||
            item.remote !== result.remote ||
            JSON.stringify(item.value) !== JSON.stringify(result.value)
          )
            return { error: 'changed' as const }
          return { ok: true as const }
        },
      }
      if (!(await store.verifyCaldav(settings, review)) || !active()) throw Error()
      set({ selection: selected, reader, page: { items, unsupported: page.skipped, incomplete: false } })
      return
    }
    const token = client ? await client.token(signal) : settings.todoist?.apiKey
    if (!token) throw Error()
    await selection()
    const source = {
      account: selected.account,
      token,
      settings,
      signal,
      current: () => active() && (!client || client.validAccess(token)),
    }
    const base = client
      ? googleTaskItems(source, selected.list)
      : todoistItems({ ...source, verifyTodoist: store.verifyTodoist }, selected, () =>
          store.db.taskSelections.get('todoist'),
        )
    const reader = base.service === 'todoist' && end !== undefined ? base.completed(interval(end)) : base
    const page = await (previous?.page.next ? previous.page.next(source) : reader.load())
    if (!active()) return
    if ('error' in page) {
      if (page.error === 'access') client?.rejectAccess()
      set(undefined)
      say(
        page.error === 'rate'
          ? '取得上限に達しました。時間をおいてください。'
          : '取得できませんでした。連携状態を確認し、最初から取得してください。',
      )
      return
    }
    const keys = page.items.filter((item) => item.value === 'deleted').map((item) => item.remote)
    const linked = new Set<string>()
    if (keys.length)
      await store.db.taskLinks
        .where('[generation+remote]')
        .anyOf(keys.map((key) => [generation, key]))
        .each((link) => {
          linked.add(link.remote)
        })
    const items = page.items.filter((item) => item.value !== 'deleted' || linked.has(item.remote))
    await selection()
    set({ selection: selected, reader, page: { ...page, items } })
  }
  async function choose(batch: Batch, item: Item & { completedAt?: string }, position: number) {
    await selection()
    const action = await reviewImport(
      {
        db: store.db,
        settings,
        active,
        verified: async () => !!(await selection()),
        rejectAccess: () => client?.rejectAccess(),
      },
      batch.selection,
      item,
      batch.reader,
    )
    if (!active()) return
    if (!action) {
      say('この項目は取り込めません。端末側の変更や未確認の処理がないか確認してください。')
      return
    }
    show({ ...action, position, completion: item.completedAt ? { at: item.completedAt, position } : undefined })
  }
  async function approve(action: Preview) {
    if (!action.apply) return
    const remove = action.kind === 'deleteLocal'
    const range = windowEnd === undefined ? undefined : interval(windowEnd)
    const info =
      action.completion && range
        ? completionDate(range.since) +
          ' 以上、' +
          completionDate(range.until) +
          ' 未満。ページ内の' +
          action.completion.position +
          '件目、完了 ' +
          completionDate(action.completion.at) +
          '。'
        : ''
    const accepted = await overlays.confirm({
      header: labels[action.kind] + 'しますか？',
      message:
        (caldav ? '表示中の' + action.position + '件目です。' : '') +
        info +
        '繰り返しのない単独のタスクであることを確認してください。' +
        (remove
          ? '端末のタスクと対応付けを削除します。編集内容と期限は失われます。議事録の原文は残ります。'
          : action.kind === 'createLocal'
            ? '同じ題名があっても別のタスクとして追加します。'
            : provider + '側は変更しません。'),
      confirm: labels[action.kind],
      signal,
      destructive: remove,
    })
    if (!accepted || !active()) return
    await action.apply()
    if (!active()) return
    show(undefined)
    set(undefined)
    say('端末に反映しました。')
  }
  return (
    <div ref={anchor}>
      <Hint>
        {todoist ? '選択中のプロジェクトから1件ずつ取り込みます。' : '選択中のリストから1件ずつ取り込みます。'}
        {caldav
          ? '未完了と完了済みが対象です。時刻付き期限や繰り返しは対象外です。復元や移動、連携解除後は重複することがあります。区別できない場合は取り込まないでください。'
          : provider + ' の予定日時と繰り返しは取り込めません。期限は予定日とは別です。'}
      </Hint>
      <ion-button fill="clear" onClick={lock}>
        閉じる
      </ion-button>
      {busy && <Hint>処理中…</Hint>}
      {message && <Hint>{message}</Hint>}
      {todoist && windowEnd !== undefined && <CompletionRange {...interval(windowEnd)} />}
      {preview ? (
        <>
          <ion-list-header>
            {labels[preview.kind]}
            {caldav ? '（表示中の' + preview.position + '件目）' : ''}
          </ion-list-header>
          {preview.local && (
            <>
              <Hint>端末の現在の内容</Hint>
              <ion-item>
                <Summary value={preview.local} />
              </ion-item>
            </>
          )}
          {preview.detail && (
            <Hint>
              {preview.detail.category}　{preview.detail.urgent ? '緊急' : '通常'}　
              {preview.detail.minute ? '議事録から登録' : preview.detail.imported ? '外部から取り込み' : '個別に登録'}
              <br />
              登録日時　{new Date(preview.detail.createdAt).toLocaleString('ja-JP')}
            </Hint>
          )}
          {preview.kind === 'conflict' && <Hint>両方の内容を確認してください。自動で上書きしません。</Hint>}
          {preview.kind === 'pending' && <Hint>先に送信結果を確認してください。</Hint>}
          {preview.kind === 'upload' && (
            <Hint>
              端末の変更があるため取り込めません。
              {caldav
                ? '端末とサーバーの内容を確認してください。'
                : todoist
                  ? '「連携済みのタスクを比較」で変更を確認してください。'
                  : '「連携済みのタスク」で変更を確認してください。'}
            </Hint>
          )}
          <Hint>{provider} の内容</Hint>
          <ion-item>
            <Summary value={preview.incoming} />
          </ion-item>
          {preview.completion && (
            <Hint>
              <Completion {...preview.completion} />
            </Hint>
          )}
          {preview.scheduled && <Hint>{provider} に予定日があります。</Hint>}
          {preview.apply && (
            <ion-button
              data-testid="tasks-apply"
              disabled={busy}
              color={preview.kind === 'deleteLocal' ? 'danger' : 'primary'}
              onClick={() => run(() => approve(preview))}
            >
              {labels[preview.kind]}
              {caldav ? '（表示中の' + preview.position + '件目）' : ''}
            </ion-button>
          )}
          <ion-button fill="clear" disabled={busy} onClick={() => show(undefined)}>
            一覧に戻る
          </ion-button>
        </>
      ) : (
        <>
          {todoist && (
            <>
              {windowEnd === undefined && <Hint>未完了タスク</Hint>}
              <ion-button
                disabled={busy}
                data-testid="tasks-completed"
                onClick={() =>
                  run(async () => {
                    const end = Date.now()
                    set(undefined)
                    until(end)
                    await load(undefined, end)
                  })
                }
              >
                直近28日間の完了分を取得
              </ion-button>
              {windowEnd !== undefined && (
                <>
                  <ion-button
                    disabled={busy}
                    data-testid="tasks-earlier"
                    onClick={() =>
                      run(async () => {
                        const end = windowEnd - period
                        set(undefined)
                        until(end)
                        await load(undefined, end)
                      })
                    }
                  >
                    前の28日間を取得
                  </ion-button>
                  <ion-button
                    disabled={busy}
                    data-testid="tasks-active"
                    onClick={() => {
                      set(undefined)
                      say('')
                      until(undefined)
                    }}
                  >
                    未完了に戻る
                  </ion-button>
                </>
              )}
            </>
          )}
          <ion-button data-testid="tasks-load" disabled={busy} onClick={() => run(() => load())}>
            {batch
              ? '最初から取得'
              : windowEnd !== undefined
                ? 'この期間を取得'
                : todoist
                  ? '未完了を取得'
                  : 'タスクを取得'}
          </ion-button>
          {batch && (
            <>
              {todoist || caldav ? (
                <Hint>
                  このページの表示は{batch.page.items.length}件、対象外は{batch.page.unsupported}件です。
                </Hint>
              ) : (
                batch.page.unsupported > 0 && <Hint>対応していない項目が{batch.page.unsupported}件あります。</Hint>
              )}
              {!batch.page.items.length && <Hint>このページに表示できる項目はありません。</Hint>}
              {batch.page.items.map((item: Item & { completedAt?: string }, index) => (
                <ion-item
                  button
                  disabled={busy}
                  data-testid={'task-incoming-' + index}
                  onClick={() => run(() => choose(batch, item, index + 1))}
                >
                  {caldav && <span slot="start">{index + 1}</span>}
                  <Summary
                    value={item.value}
                    completion={item.completedAt ? { at: item.completedAt, position: index + 1 } : undefined}
                  />
                </ion-item>
              ))}
              {batch.page.incomplete && <Hint>取得上限に達しました。一覧は一部のみです。</Hint>}
              {batch.page.next && (
                <ion-button disabled={busy} onClick={() => run(() => load(batch))}>
                  次のページ
                </ion-button>
              )}
            </>
          )}
        </>
      )}
    </div>
  )
}
