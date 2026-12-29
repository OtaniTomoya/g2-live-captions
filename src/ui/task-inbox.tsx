import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { googleTasksClient } from '../calendar-connection'
import { googleTaskItems, type Item } from '../google-task-items'
import { reviewImport } from '../task-import'
import type { Selection } from '../task-links'
import type { Observation } from '../task-sync'
import { todoistItems } from '../todoist-projects'
import { Hint } from './common'
import { useData, useEnv } from './env'
import { useExport } from './use-export'

type Reader = ReturnType<typeof googleTaskItems>
type Page = Exclude<Awaited<ReturnType<Reader['load']>>, { error: string }>
type Preview = NonNullable<Awaited<ReturnType<typeof reviewImport>>>
type Batch = { selection: Selection; reader: Reader | ReturnType<typeof todoistItems>; page: Page }
const labels = {
  pending: '送信結果が未確認です',
  conflict: '変更が競合しています',
  upload: '端末からの送信が必要です',
  createLocal: '端末に追加',
  updateLocal: '端末を更新',
  deleteLocal: '端末から削除',
  same: '一致を記録',
}
export function Summary({ value }: { value: Observation }) {
  if (typeof value === 'string') return <Hint>{value === 'deleted' ? '削除済み' : '確認できません'}</Hint>
  return (
    <ion-label class="ion-text-wrap">
      <bdi style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{value.title}</bdi>
      <p>
        {value.done ? '完了' : '未完了'}　{value.due ? '期限 ' + value.due : '期限なし'}
      </p>
    </ion-label>
  )
}
export function TaskInbox({
  generation,
  close,
  service = 'google',
}: {
  service?: 'google' | 'todoist'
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
  const todoist = service === 'todoist'
  const provider = todoist ? 'Todoist' : 'Google'
  const client = todoist ? undefined : googleTasksClient(store)
  const [batch, set] = useState<Batch>()
  const [preview, show] = useState<Preview>()
  const [busy, wait] = useState(false)
  const [message, say] = useState('')
  const running = useRef(false)
  async function selection() {
    const record = todoist ? settings.todoist : settings.googleTasks
    if (
      !active() ||
      settings.privateMode ||
      !record ||
      !(todoist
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
  async function load(previous?: Batch) {
    const selected = await selection()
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
    const reader = client
      ? googleTaskItems(source, selected.list)
      : todoistItems({ ...source, verifyTodoist: store.verifyTodoist }, selected, () =>
          store.db.taskSelections.get('todoist'),
        )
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
  async function choose(batch: Batch, item: Item) {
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
    show(action)
  }
  async function approve(action: Preview) {
    if (!action.apply) return
    const remove = action.kind === 'deleteLocal'
    const accepted = await overlays.confirm({
      header: labels[action.kind] + 'しますか？',
      message:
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
        {todoist
          ? '選択中のプロジェクトの未完了タスクを1件ずつ取り込みます。'
          : '選択中のリストから1件ずつ取り込みます。'}
        {provider} の予定日時と繰り返しは取り込めません。期限は予定日とは別です。
      </Hint>
      <ion-button fill="clear" onClick={lock}>
        閉じる
      </ion-button>
      {busy && <Hint>処理中…</Hint>}
      {message && <Hint>{message}</Hint>}
      {preview ? (
        <>
          <ion-list-header>{labels[preview.kind]}</ion-list-header>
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
              {preview.detail.minute ? '議事録から登録' : '個別に登録'}
              <br />
              登録日時　{new Date(preview.detail.createdAt).toLocaleString('ja-JP')}
            </Hint>
          )}
          {preview.kind === 'conflict' && <Hint>両方の内容を確認してください。自動で上書きしません。</Hint>}
          {preview.kind === 'pending' && <Hint>先に送信結果を確認してください。</Hint>}
          {preview.kind === 'upload' && (
            <Hint>
              端末の変更があるため取り込めません。{!todoist && '「連携済みのタスク」で変更を確認してください。'}
            </Hint>
          )}
          <Hint>{provider} の内容</Hint>
          <ion-item>
            <Summary value={preview.incoming} />
          </ion-item>
          {preview.scheduled && <Hint>{provider} に予定日があります。</Hint>}
          {preview.apply && (
            <ion-button
              data-testid="tasks-apply"
              disabled={busy}
              color={preview.kind === 'deleteLocal' ? 'danger' : 'primary'}
              onClick={() => run(() => approve(preview))}
            >
              {labels[preview.kind]}
            </ion-button>
          )}
          <ion-button fill="clear" disabled={busy} onClick={() => show(undefined)}>
            一覧に戻る
          </ion-button>
        </>
      ) : (
        <>
          <ion-button data-testid="tasks-load" disabled={busy} onClick={() => run(() => load())}>
            {batch ? '最初から取得' : 'タスクを取得'}
          </ion-button>
          {batch && (
            <>
              {todoist ? (
                <Hint>
                  このページの表示は{batch.page.items.length}件、対象外は{batch.page.unsupported}件です。
                </Hint>
              ) : (
                batch.page.unsupported > 0 && <Hint>対応していない項目が{batch.page.unsupported}件あります。</Hint>
              )}
              {!batch.page.items.length && <Hint>このページに表示できる項目はありません。</Hint>}
              {batch.page.items.map((item, index) => (
                <ion-item
                  button
                  disabled={busy}
                  data-testid={'task-incoming-' + index}
                  onClick={() => run(() => choose(batch, item))}
                >
                  <Summary value={item.value} />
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
