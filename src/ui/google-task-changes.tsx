import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { googleTasksClient } from '../calendar-connection'
import { googleTaskItems, type Item } from '../google-task-items'
import { abandonGoogleWrite, googleLinked } from '../google-task-linked'
import { googleListName } from '../google-task-lists'
import type { TaskLink } from '../task-links'
import { compareLinkedTask, type SharedTask, taskObservation, validSharedTask } from '../task-sync'
import type { TaskRow } from '../tasks'
import { Hint } from './common'
import { useData, useEnv } from './env'
import { Summary } from './google-task-inbox'
import { useRecords } from './people'
import { useExport } from './use-export'

type Pair = { link: TaskLink; row: TaskRow }
type Preview = Pair & { title: string; item: Item }
export function TaskChanges({ generation, close }: { generation: string; close: () => void }) {
  const { store, overlays } = useEnv()
  const { db } = store
  const { settings } = useData()
  const start = useRef(settings)
  const { active, signal, anchor, lock } = useExport(settings, close, () => {})
  useLayoutEffect(() => {
    if (settings !== start.current) lock()
  }, [settings])
  const client = googleTasksClient(store)
  const [preview, show] = useState<Preview>()
  const [message, say] = useState('')
  const [busy, wait] = useState(false)
  const running = useRef(false)
  const { value, notice } = useRecords(
    async () => {
      const links = await db.taskLinks.where('generation').equals(generation).toArray()
      const rows = await db.tasks.bulkGet(links.map((link) => link.local))
      const pairs: Pair[] = []
      links.forEach((link, index) => {
        const row = rows[index]
        if (row) pairs.push({ row, link })
      })
      return pairs.sort((a, b) => Number(!!b.link.write) - Number(!!a.link.write))
    },
    undefined,
    true,
  )
  const verify = async () =>
    active() &&
    !settings.privateMode &&
    !!settings.googleTasks &&
    (await store.verifyCalendar(settings.googleTasks, 'googleTasks')) &&
    active()
  async function selection({ link, row }: Pair) {
    if (!(await verify())) throw Error()
    const target = await db.taskSelections.get('google')
    if (
      !target ||
      target.generation !== generation ||
      target.account !== settings.googleTasks?.generation ||
      (await db.taskLinks.get(link.local))?.stamp !== link.stamp ||
      (await db.tasks.get(link.local))?.revision !== row.revision ||
      !active()
    )
      throw Error()
    return target
  }
  async function access(pair: Pair) {
    const target = await selection(pair)
    const token = await client.token(signal)
    await selection(pair)
    const source = {
      token,
      settings,
      signal,
      account: target.account,
      current: () => active() && client.validAccess(token),
    }
    const name = await googleListName(source, target.list)
    if ('error' in name) {
      if (name.error === 'access') client.rejectAccess()
      throw Error()
    }
    await selection(pair)
    return {
      title: name.title,
      reader: googleTaskItems(source, target.list),
      action: googleLinked({ db, source, verify, rejectAccess: () => client.rejectAccess() }, target),
    }
  }
  async function run(job: () => Promise<void>) {
    if (!active() || running.current) return
    running.current = true
    wait(true)
    say('')
    try {
      await job()
    } catch {
      if (active()) {
        show(undefined)
        say('処理を確認できませんでした。連携状態と変更内容を確認してください。未確認の操作は再送しません。')
      }
    } finally {
      running.current = false
      if (active()) wait(false)
    }
  }
  async function compare(pair: Pair) {
    const { reader, title } = await access(pair)
    const item = await reader.read(pair.link.remote)
    if ('error' in item) {
      if (item.error === 'access') client.rejectAccess()
      throw Error()
    }
    await selection(pair)
    show({ ...pair, title, item })
  }
  async function change(before: Preview, approved: SharedTask | 'deleted') {
    const { row, link, item } = before
    const deleting = approved === 'deleted'
    if (
      item.value === 'deleted' ||
      !(await overlays.confirm({
        header: deleting ? '端末とGoogleの両方から削除しますか？' : '表示した変更を反映しますか？',
        message:
          'Googleで繰り返しのない単独のタスクであることを確認してください。処理中は子タスクを追加しないでください。' +
          (deleting
            ? 'Googleのメモや予定も失われます。端末の議事録原文は残ります。'
            : '変更後の内容が両方に反映されます。'),
        confirm: deleting ? '両方から削除' : '反映する',
        destructive: deleting,
        signal,
      }))
    )
      return
    const { title, action } = await access(before)
    if (title !== before.title) throw Error()
    await action.apply({
      selection: await selection(before),
      expected: row,
      stamp: link.stamp,
      remote: item.remote,
      value: item.value,
      version: item.version,
      approved,
    })
    if (active()) {
      show(undefined)
      say(deleting ? '両方から削除しました。' : '変更を反映しました。')
    }
  }
  async function recover(pair: Pair, abandon: boolean) {
    const { link } = pair
    if (!link.write) return
    const removing = link.write.result === 'deleted'
    if (
      !(await overlays.confirm({
        header: abandon ? '未確認の記録を解除しますか？' : 'Googleで結果を確認しますか？',
        message: abandon
          ? '対応付けは残ります。Googleで変更が遅れて反映されることがあります。変更は取り消せません。'
          : removing
            ? 'Googleの削除を確認できた場合、端末からも削除します。'
            : 'Googleの内容が送信内容と一致した場合、端末にも反映します。',
        destructive: abandon || removing,
        confirm: abandon ? '記録を解除' : '確認して反映',
        signal,
      }))
    )
      return
    if (abandon) await abandonGoogleWrite({ db, settings, active }, await selection(pair), link.local, link.write.id)
    else await (await access(pair)).action.reconcile(link.local, link.write.id)
    if (active()) say(abandon ? '未確認の記録を解除しました。' : '結果を確認して反映しました。')
  }
  function local({ row }: Pair) {
    const observation = taskObservation(row)
    return typeof observation !== 'string' && validSharedTask(observation, settings)
      ? observation
      : ('missing' as const)
  }
  function detail(pair: Pair) {
    const { row } = pair
    return (
      <>
        <ion-item>
          <Summary value={local(pair)} />
        </ion-item>
        <Hint>
          {row.category}　{row.urgent ? '緊急' : '通常'}　登録日時　{new Date(row.createdAt).toLocaleString('ja-JP')}
        </Hint>
      </>
    )
  }
  function comparison(before: Preview) {
    const { item, link, row } = before
    const plan = compareLinkedTask(local(before), item.value, link.baseline, settings, row.revision === link.revision)
    return (
      <>
        <Hint>
          Google のリスト　<bdi style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{before.title}</bdi>
        </Hint>
        <Hint>端末の内容</Hint>
        {detail(before)}
        <Hint>Google の内容</Hint>
        <ion-item>
          <Summary value={item.value} />
        </ion-item>
        {item.scheduled && <Hint>Googleの予定日は同期しません。</Hint>}
        {plan.kind === 'updateRemote' || plan.kind === 'updateBoth' ? (
          <>
            <Hint>{plan.kind === 'updateBoth' ? '端末とGoogleの変更後' : 'Googleの変更後'}</Hint>
            <ion-item>
              <Summary value={plan.value} />
            </ion-item>
            <ion-button
              data-testid="linked-update"
              disabled={busy}
              onClick={() => run(() => change(before, plan.value))}
            >
              変更を確認
            </ion-button>
          </>
        ) : plan.kind === 'same' && row.revision === link.revision && link.version === item.version ? (
          <>
            <Hint>両方の内容が一致しています。</Hint>
            <ion-button
              data-testid="linked-delete"
              color="danger"
              disabled={busy}
              onClick={() => run(() => change(before, 'deleted'))}
            >
              両方から削除
            </ion-button>
          </>
        ) : (
          <Hint>
            {plan.kind === 'conflict'
              ? '変更が競合しています。両方の内容を見直してください。'
              : '「タスクの取り込み」で最新の状態を確認してください。'}
          </Hint>
        )}
        <ion-button disabled={busy} fill="clear" onClick={() => show(undefined)}>
          戻る
        </ion-button>
      </>
    )
  }
  const shown =
    preview &&
    value?.some(({ row, link }) => link.stamp === preview.link.stamp && row.revision === preview.row.revision)
      ? preview
      : undefined
  return (
    <div ref={anchor}>
      <Hint>
        単独のタスクだけを扱います。Googleのメモや繰り返しは表示されません。削除や完了状態の変更時には子タスクの有無も調べます。
      </Hint>
      <ion-button fill="clear" onClick={lock}>
        閉じる
      </ion-button>
      {notice}
      {message && <Hint>{message}</Hint>}
      {busy && <Hint>処理中…</Hint>}
      {shown ? (
        comparison(shown)
      ) : (
        <>
          {preview && !busy && <Hint>端末の内容が変わりました。もう一度確認してください。</Hint>}
          {value?.length === 0 && <Hint>連携済みのタスクはありません。</Hint>}
          {value?.map((pair, index) => {
            const write = pair.link.write
            const comparable = local(pair) !== 'missing'
            return (
              <div key={pair.link.stamp}>
                {detail(pair)}
                {!comparable && (
                  <Hint>
                    {pair.row.status.startsWith('dismissed')
                      ? '対象外です。比較するには「やること」の「対象外」で「復元」を押してください。'
                      : '比較できません。「やること」で内容を確認してください。'}
                  </Hint>
                )}
                {write ? (
                  <>
                    <Hint>結果が未確認です。{write.result === 'deleted' ? '両方から削除' : '送信した内容'}</Hint>
                    {write.result !== 'deleted' && validSharedTask(write.result, settings) && (
                      <ion-item>
                        <Summary value={write.result} />
                      </ion-item>
                    )}
                    {write.revision !== pair.row.revision ? (
                      <Hint>
                        送信後に端末で編集したため、結果を反映できません。Google側の状態を確認し、未確認の記録を解除してください。
                        {comparable && '解除後に「Googleと比較」を押してください。'}
                      </Hint>
                    ) : (
                      <ion-button
                        data-testid={'linked-recover-' + index}
                        disabled={busy}
                        onClick={() => run(() => recover(pair, false))}
                      >
                        結果を確認
                      </ion-button>
                    )}
                    <ion-button
                      data-testid={'linked-abandon-' + index}
                      color="danger"
                      disabled={busy}
                      onClick={() => run(() => recover(pair, true))}
                    >
                      未確認の記録を解除
                    </ion-button>
                  </>
                ) : (
                  comparable && (
                    <ion-button
                      disabled={busy}
                      data-testid={'linked-read-' + index}
                      onClick={() => run(() => compare(pair))}
                    >
                      Googleと比較
                    </ion-button>
                  )
                )}
              </div>
            )
          })}
        </>
      )}
    </div>
  )
}
