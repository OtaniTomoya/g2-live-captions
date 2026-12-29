import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { createTodo } from '../caldav-content'
import { CaldavUnsent, caldavCreation } from '../caldav-create'
import { selectedCaldavName } from '../caldav-discovery'
import { reviewChoice } from '../task-choice'
import { type SharedTask, taskObservation } from '../task-sync'
import { compareTasks, type TaskRow } from '../tasks'
import { Hint } from './common'
import { useData, useEnv } from './env'
import { Summary } from './task-inbox'
import { useExport } from './use-export'

function detail(row: TaskRow) {
  return row.category + '・' + (row.urgent ? '緊急' : '通常') + '　' + new Date(row.createdAt).toLocaleString('ja-JP')
}
type Entry = { row: TaskRow; value: SharedTask; apply: () => Promise<void> }
type Preview = { origin: string; name: string; entries: Entry[]; pending: string | undefined }
export function CaldavOutbox({
  generation,
  pending,
  close,
}: {
  generation: string
  pending: string | undefined
  close: () => void
}) {
  const { store, overlays } = useEnv()
  const { db } = store
  const { settings } = useData()
  const start = useRef(settings)
  const { active, anchor, signal, lock } = useExport(settings, close, () => {})
  useLayoutEffect(() => {
    if (start.current !== settings) lock()
  }, [settings])
  const [page, set] = useState<Preview>()
  const [busy, wait] = useState(false)
  const [message, say] = useState('')
  const running = useRef(false)
  const context = { active, settings, signal, verify: store.verifyCaldav }
  async function run(job: () => Promise<string>) {
    if (!active() || running.current) return
    running.current = true
    wait(true)
    say('')
    try {
      const status = await job()
      if (active()) say(status)
    } catch (error) {
      if (active()) {
        set(undefined)
        say(
          error instanceof CaldavUnsent
            ? '送信していません。リストとタスクを確認し、候補を表示し直してください。'
            : '結果を確認できませんでした。連携状態と端末の変更を確認してください。未確認の作成は再送しません。',
        )
      }
    } finally {
      running.current = false
      if (active()) wait(false)
    }
  }
  async function selection() {
    const target = await db.taskSelections.get('caldav')
    if (
      !active() ||
      settings.privateMode ||
      !target ||
      target.account !== settings.caldav?.generation ||
      target.generation !== generation ||
      target.pending?.id !== pending
    )
      throw Error()
    return target
  }
  async function load() {
    set(undefined)
    const target = await selection()
    const review = await reviewChoice(db, target.account, 'caldav')
    if (review.generation !== generation || review.pending !== pending || review.stamp !== target.importStamp)
      throw Error()
    const name = await selectedCaldavName({ ...context, review })
    const action = caldavCreation(db, context, target, name)
    const entries: Entry[] = []
    if (pending) entries.push(await action.recover())
    else {
      const unavailable = new Set(await db.taskLinks.toCollection().primaryKeys())
      for (const other of await db.taskSelections.toArray()) if (other.pending) unavailable.add(other.pending.local)
      for (const row of (await db.tasks.toArray()).sort(compareTasks)) {
        const value = taskObservation(row)
        if (unavailable.has(row.id) || typeof value === 'string' || !createTodo(value, settings, new Date())) continue
        entries.push({ row, value, apply: () => action.create(row) })
      }
    }
    if (!(await store.verifyCaldav(settings, review)) || !active()) throw Error()
    if (!settings.caldav) throw Error()
    set({ origin: settings.caldav.origin, name, entries, pending })
    return entries.length ? '' : '送信できる未連携のタスクはありません。'
  }
  async function approve(preview: Preview, index: number) {
    const entry = preview.entries[index]
    if (!entry) throw Error()
    const { title, due, done } = entry.value
    if (preview.pending !== pending) throw Error()
    if (
      !(await overlays.confirm({
        header: pending ? '対応付けますか？' : 'CalDAV に作成しますか？',
        message:
          preview.origin +
          '\n' +
          preview.name +
          '（表示中の' +
          (index + 1) +
          '件目）\n' +
          title +
          '\n' +
          (done ? '完了' : '未完了') +
          '　' +
          (due ? '期限 ' + due : '期限なし') +
          '\n端末のみ　' +
          detail(entry.row) +
          (pending ? '\n作成の再送はしません。' : '\n同じ内容がある場合は重複します。'),
        signal,
        confirm: pending ? '対応付ける' : '作成する',
      }))
    )
      return ''
    await selection()
    set(undefined)
    await entry.apply()
    return pending ? '対応付けました。' : 'CalDAV に作成しました。'
  }
  async function abandon() {
    const target = await selection()
    if (
      !pending ||
      !(await overlays.confirm({
        header: '未確認の記録を解除しますか？',
        message: '作成済みか、後から作成される可能性があります。再送すると重複します。どちらのタスクも削除しません。',
        signal,
        destructive: true,
        confirm: '記録を解除',
      }))
    )
      return ''
    await caldavCreation(db, context, target, '').abandon()
    set(undefined)
    return '未確認の記録を解除しました。'
  }
  return (
    <div ref={anchor}>
      <Hint>
        {pending
          ? '作成結果が未確認です。同じタスクを再送せず、サーバーで内容を照合します。'
          : '未連携のタスクを1件ずつ作成します。件名、期限、完了状態を送信します。復元や連携解除の後は重複にご注意ください。'}
      </Hint>
      <ion-button fill="clear" onClick={lock}>
        閉じる
      </ion-button>
      <ion-button disabled={busy} data-testid="dav-load" onClick={() => run(load)}>
        {pending ? '作成結果を照合' : '送信候補を表示'}
      </ion-button>
      {pending && (
        <ion-button disabled={busy} data-testid="dav-abandon" color="danger" onClick={() => run(abandon)}>
          未確認の記録を解除
        </ion-button>
      )}
      {busy && <Hint>確認中…</Hint>}
      {message && <Hint>{message}</Hint>}
      {page && page.pending === pending && (
        <>
          <Hint>
            送信先　<bdi style={{ overflowWrap: 'anywhere' }}>{page.origin}</bdi>
            <br />
            CalDAV のリスト　<bdi>{page.name}</bdi>
          </Hint>
          <Hint>分類・優先度・登録日時は端末だけの情報です。区別できない場合は中止してください。</Hint>
          {page.entries.map(({ value, row }, i) => (
            <ion-item
              key={i}
              button
              disabled={busy}
              data-testid={'dav-send-' + i}
              onClick={() => run(() => approve(page, i))}
            >
              <ion-note slot="start">{i + 1}</ion-note>
              <div>
                <Summary value={value} />
                <ion-note>{detail(row)}</ion-note>
              </div>
              <span slot="end">{pending ? '対応付け' : '作成'}</span>
            </ion-item>
          ))}
        </>
      )}
    </div>
  )
}
