import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { reviewImport } from '../task-import'
import type { TaskLink } from '../task-links'
import { taskObservation, validSharedTask } from '../task-sync'
import type { TaskRow } from '../tasks'
import { compareTodoist } from '../todoist-comparison'
import { todoistEdit } from '../todoist-edit'
import { todoistWriteExclusion } from '../todoist-observation'
import { todoistItems } from '../todoist-projects'
import { Hint } from './common'
import { useData, useEnv } from './env'
import { useRecords } from './people'
import { Summary } from './task-inbox'
import { useExport } from './use-export'

type Pair = { link: TaskLink; row: TaskRow }
type Review = { pair: Pair; at: string; title: string; apply: () => Promise<unknown> }
type Snapshot = NonNullable<Awaited<ReturnType<typeof compareTodoist>>>
function Comparison({ snapshot }: { snapshot: Snapshot }) {
  const { plan, local, item, baseline, title, hasParent, hasSection } = snapshot
  const label = { title: '件名', due: '期限', done: '完了状態', deletion: '削除' }
  return (
    <>
      <Hint>
        プロジェクト　<bdi style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{title}</bdi>
      </Hint>
      <Hint>前回の照合内容</Hint>
      <ion-item>
        <Summary value={baseline} />
      </ion-item>
      <Hint>端末の内容</Hint>
      <ion-item>
        <Summary value={local} />
      </ion-item>
      <Hint>Todoist の内容</Hint>
      <ion-item>
        <Summary value={item.value} />
      </ion-item>
      <Hint>
        {item.scheduled ? '予定日あり' : '予定日なし'}　
        {hasParent === null ? '親タスク不明' : hasParent ? '親タスクあり' : '親タスクなし'}　
        {hasSection === null ? 'セクション不明' : hasSection ? 'セクションあり' : 'セクションなし'}
      </Hint>
      {plan.kind === 'same' && <Hint>内容は一致しています。</Hint>}
      {plan.kind === 'conflict' && (
        <Hint>
          変更が競合しています。両方の内容を確認してください。対象は
          {plan.fields.map((field) => label[field]).join('、')}です。
        </Hint>
      )}
      {plan.kind === 'updateLocal' && (
        <Hint>
          {hasParent === true
            ? '子タスクは取り込めません。'
            : hasParent === null
              ? 'Todoist で単独のタスクか確認してください。'
              : '「タスクの取り込み」で端末に反映できます。'}
        </Hint>
      )}
      {plan.kind === 'updateRemote' && <Hint>端末側に変更があります。</Hint>}
      {plan.kind === 'updateBoth' && (
        <>
          <Hint>両方の変更をまとめた案</Hint>
          <ion-item>
            <Summary value={plan.value} />
          </ion-item>
        </>
      )}
    </>
  )
}
export function TodoistLinked({
  generation,
  close,
  compare = false,
}: {
  generation: string
  close: () => void
  compare?: boolean
}) {
  const { store, overlays } = useEnv()
  const { db } = store
  const { settings } = useData()
  const start = useRef(settings)
  const { active, signal, anchor, lock } = useExport(settings, close, () => {})
  useLayoutEffect(() => {
    if (settings !== start.current) lock()
  }, [settings])
  const [preview, show] = useState<Review | { pair: Pair; snapshot: Snapshot }>()
  const [message, say] = useState('')
  const [busy, wait] = useState(false)
  const running = useRef(false)
  const { value, notice } = useRecords(
    async () => {
      const links = await db.taskLinks.where('generation').equals(generation).toArray()
      const rows = await db.tasks.bulkGet(links.map((link) => link.local))
      const pairs: Pair[] = []
      links.forEach((link, i) => {
        const row = rows[i]
        const value = taskObservation(row)
        if (row && typeof value !== 'string' && validSharedTask(value, settings)) pairs.push({ row, link })
      })
      return pairs
    },
    undefined,
    true,
  )
  async function run(job: () => Promise<void>, writing = false) {
    if (!active() || running.current) return
    running.current = true
    wait(true)
    say('')
    try {
      await job()
    } catch {
      if (active()) {
        show(undefined)
        say(
          compare
            ? writing
              ? '処理を確認できませんでした。Todoist 側の内容をご確認ください。未確認の操作は再送しません。'
              : '比較できませんでした。連携状態とタスクの取り込みを確認してください。'
            : '削除を確認できませんでした。端末のタスクは削除していません。連携と履歴を確認してください。',
        )
      }
    } finally {
      running.current = false
      if (active()) wait(false)
    }
  }
  const verified = async () => active() && !settings.privateMode && (await store.verifyTodoist(settings)) && active()
  async function writer() {
    const account = settings.todoist
    const target = await db.taskSelections.get('todoist')
    if (
      !target ||
      !account ||
      target.account !== account.generation ||
      target.generation !== generation ||
      !(await verified())
    )
      throw Error()
    return todoistEdit(
      db,
      {
        account: account.generation,
        token: account.apiKey,
        signal,
        settings,
        current: active,
        verifyTodoist: verified,
      },
      target,
    )
  }
  async function edit(pair: Pair, snapshot: Snapshot) {
    const { title, item, plan } = snapshot
    if (plan.kind !== 'updateRemote' && plan.kind !== 'updateBoth') throw Error()
    const exclusive = await overlays.confirm({
      header: '同時に操作していませんか？',
      message:
        '確認後の競合を防げません。別の端末や自動処理が編集すると、他の変更を上書きすることがあります。共有や移動で変更内容が他の人に見える可能性があります。結果の確認が終わるまで、この専用プロジェクトを他で操作しないでください。',
      confirm: '同時操作なし・変更する',
      signal,
    })
    if (!exclusive || !active()) return
    await (await writer()).apply({
      title,
      item,
      approved: plan.value,
      expected: pair.row,
      stamp: pair.link.stamp,
      exclusive,
    })
    if (active()) {
      show(undefined)
      say('変更結果を確認しました。')
    }
  }
  async function recover(pair: Pair, abandon: boolean) {
    const write = pair.link.write
    if (
      !write ||
      !(await overlays.confirm({
        header: abandon ? '未確認の記録を解除しますか？' : '変更結果を確認しますか？',
        message: abandon
          ? 'Todoist では変更済みの可能性があります。変更は取り消されません。'
          : 'Todoist を読み直し、一致した結果を端末に反映します。再送しません。',
        confirm: abandon ? '記録を解除' : '確認して反映',
        destructive: abandon,
        signal,
      })) ||
      !active()
    )
      return
    const service = await writer()
    if (abandon) await service.abandon(pair.row.id, write.id)
    else await service.reconcile(pair.row.id, write.id)
    if (active()) say(abandon ? '未確認の記録を解除しました。' : '変更結果を確認しました。')
  }
  function actions(pair: Pair, snapshot: Snapshot) {
    const { item, plan } = snapshot
    if (plan.kind !== 'updateRemote' && plan.kind !== 'updateBoth') return null
    if (plan.value.done !== item.value.done) return <Hint>完了・再開は Todoist で操作して取り込んでください。</Hint>
    if (plan.kind === 'updateBoth' && snapshot.hasParent !== false)
      return <Hint>単独のタスクと確認できないため、変更をまとめられません。</Hint>
    if (!settings.todoist) return null
    const exclusion = todoistWriteExclusion(settings, settings.todoist.apiKey, plan.value, item.value.title)
    if (exclusion)
      return (
        <Hint>
          {exclusion === 'length'
            ? '件名は1,024文字以内にしてください。絵文字などは複数文字として数えます。'
            : 'この件名または期限は送信できません。'}
        </Hint>
      )
    return (
      <>
        {plan.kind === 'updateRemote' && (
          <>
            <Hint>変更後</Hint>
            <ion-item>
              <Summary value={plan.value} />
            </ion-item>
          </>
        )}
        <Hint>
          変更するのは件名・期限の差分だけです。予定日は変わりません。期限の設定には有料プランが必要な場合があります。
        </Hint>
        <ion-button data-testid="edit-linked" disabled={busy} onClick={() => run(() => edit(pair, snapshot), true)}>
          Todoist の変更を確認
        </ion-button>
      </>
    )
  }
  async function inspect(pair: Pair) {
    const { link, row } = pair
    const account = settings.todoist
    if (!account || !(await verified())) throw Error()
    const selected = () => db.taskSelections.get('todoist')
    const target = await selected()
    if (!target || target.account !== account.generation || target.generation !== generation || link.write || !active())
      throw Error()
    const current = async () =>
      (await db.taskLinks.get(row.id))?.stamp === link.stamp &&
      (await db.tasks.get(row.id))?.revision === row.revision &&
      (await verified())
    if (!(await current())) throw Error()
    if (!compare && !link.version.startsWith('t')) {
      say('古い連携のため削除を確認できません。「タスクの取り込み」で先に照合してください。')
      return
    }
    const reader = todoistItems(
      { account: account.generation, token: account.apiKey, signal, settings, current: active, verifyTodoist: current },
      target,
      selected,
    )
    if (compare) {
      const snapshot = await compareTodoist(reader, link, row, settings)
      if (!snapshot || !(await current())) throw Error()
      show({ pair, snapshot })
      return
    }
    const title = await reader.personal()
    const history = reader.deletion(link.remote, link.version, title)
    const marker = await history.observe()
    if ('error' in marker) throw Error()
    const review = await reviewImport({ db, settings, active, verified: current }, target, marker, history)
    if (!(await current())) throw Error()
    if (review?.kind === 'conflict') {
      say('端末側に変更があります。自動で削除しません。')
      return
    }
    if (review?.kind !== 'deleteLocal' || !review.apply) throw Error()
    show({ pair, at: marker.deletedAt, title, apply: review.apply })
  }
  async function remove(review: Review) {
    if (
      !(await overlays.confirm({
        header: '端末から削除しますか？',
        message:
          '履歴は遅れて反映される場合があります。Todoist で対象タスクが削除済みであることを確認してください。端末のタスクと対応付けは失われます。議事録の原文は残ります。',
        confirm: '端末から削除',
        destructive: true,
        signal,
      })) ||
      !active()
    )
      return
    await review.apply()
    if (active()) {
      show(undefined)
      say('端末から削除しました。')
    }
  }
  const unchanged =
    preview &&
    value?.some(
      ({ link, row }) =>
        link.local === preview.pair.link.local &&
        link.stamp === preview.pair.link.stamp &&
        row.revision === preview.pair.row.revision,
    )
  return (
    <div ref={anchor}>
      <Hint>
        {compare
          ? '選択したタスクを Todoist と比較します。比較だけでは変更しません。完了・再開・削除は Todoist で操作してください。'
          : '選択したタスクの操作履歴を Todoist から取得し、削除を確認します。履歴が利用できない場合は削除できません。'}
      </Hint>
      <ion-button fill="clear" onClick={lock}>
        閉じる
      </ion-button>
      {notice}
      {busy && <Hint>確認中…</Hint>}
      {message && <Hint>{message}</Hint>}
      {preview && unchanged ? (
        'snapshot' in preview ? (
          <>
            <Comparison snapshot={preview.snapshot} />
            {actions(preview.pair, preview.snapshot)}
            <ion-button fill="clear" disabled={busy} onClick={() => show(undefined)}>
              一覧に戻る
            </ion-button>
          </>
        ) : (
          <>
            <Hint>
              プロジェクト　<bdi style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{preview.title}</bdi>
              <br />
              削除日時　{new Date(preview.at).toLocaleString('ja-JP')}
            </Hint>
            <ion-item>
              <Summary value={taskObservation(preview.pair.row)} />
            </ion-item>
            <Hint>
              {preview.pair.row.category}　{preview.pair.row.urgent ? '緊急' : '通常'}　
              {preview.pair.row.minuteId ? '議事録から登録' : '個別に登録'}
              <br />
              登録日時　{new Date(preview.pair.row.createdAt).toLocaleString('ja-JP')}
            </Hint>
            <ion-button
              data-testid="remove-local"
              disabled={busy}
              color="danger"
              onClick={() => run(() => remove(preview))}
            >
              端末から削除
            </ion-button>
            <ion-button fill="clear" disabled={busy} onClick={() => show(undefined)}>
              一覧に戻る
            </ion-button>
          </>
        )
      ) : (
        <>
          {preview && !busy && <Hint>内容が変わりました。もう一度確認してください。</Hint>}
          {value?.length === 0 && <Hint>確認できるタスクはありません。</Hint>}
          {value?.map((pair, i) =>
            compare && pair.link.write ? (
              <div key={pair.link.stamp}>
                <Hint>送信結果が未確認です。端末の内容</Hint>
                <ion-item>
                  <Summary value={taskObservation(pair.row)} />
                </ion-item>
                {pair.link.write.result !== 'deleted' && validSharedTask(pair.link.write.result, settings) && (
                  <>
                    <Hint>変更の予定</Hint>
                    <ion-item>
                      <Summary value={pair.link.write.result} />
                    </ion-item>
                  </>
                )}
                {pair.link.write.revision !== pair.row.revision ? (
                  <Hint>端末で編集したため結果を反映できません。Todoist で確認して記録を解除してください。</Hint>
                ) : (
                  <ion-button
                    disabled={busy}
                    data-testid="recover-linked"
                    onClick={() => run(() => recover(pair, false), true)}
                  >
                    変更結果を確認
                  </ion-button>
                )}
                <ion-button
                  disabled={busy}
                  data-testid="abandon-linked"
                  fill="clear"
                  onClick={() => run(() => recover(pair, true), true)}
                >
                  未確認の記録を解除
                </ion-button>
              </div>
            ) : (
              <ion-item
                key={pair.link.stamp}
                button
                disabled={busy || !!pair.link.write}
                data-testid={(compare ? 'check-linked-' : 'check-removal-') + i}
                onClick={() => run(() => inspect(pair))}
              >
                <Summary value={taskObservation(pair.row)} />
                {pair.link.write && <ion-note>送信結果が未確認です</ion-note>}
              </ion-item>
            ),
          )}
        </>
      )}
    </div>
  )
}
