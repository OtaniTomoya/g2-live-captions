import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { clearCaldavWrite, linkedCalDAV } from '../caldav-linked'
import type { TaskLink } from '../task-links'
import { taskObservation, validSharedTask } from '../task-sync'
import { Hint } from './common'
import { useData, useEnv } from './env'
import { useRecords } from './people'
import { Summary } from './task-inbox'
import { useExport } from './use-export'

type Action = Awaited<ReturnType<typeof linkedCalDAV>>
type Preview = { link: TaskLink; action: Action; result: Awaited<ReturnType<Action['load']>> }
export function CaldavLinked({ generation, close }: { generation: string; close: () => void }) {
  const { store, overlays } = useEnv()
  const { db } = store
  const { settings } = useData()
  const start = useRef(settings)
  const { active, anchor, signal, lock } = useExport(settings, close, () => {})
  useLayoutEffect(() => {
    if (settings !== start.current) lock()
  }, [settings])
  const [preview, show] = useState<Preview>()
  const [busy, wait] = useState(false)
  const [message, say] = useState('')
  const running = useRef(false)
  const { value, notice } = useRecords(
    async () => {
      const links = await db.taskLinks.where('generation').equals(generation).toArray()
      const rows = await db.tasks.bulkGet(links.map((link) => link.local))
      return links.map((link, i) => ({ link, row: rows[i] }))
    },
    undefined,
    true,
  )
  async function run(job: () => Promise<void>) {
    if (!active() || running.current) return
    running.current = true
    say('')
    wait(true)
    try {
      await job()
    } catch {
      if (active()) {
        show(undefined)
        say('照合できませんでした。接続とサーバーの内容を確認してください。未確認の変更は再送しません。')
      }
    } finally {
      running.current = false
      if (active()) wait(false)
    }
  }
  async function select(link: TaskLink) {
    const target = await db.taskSelections.get('caldav')
    if (!target || target.generation !== generation || !(await store.verifyCaldav(settings)) || !active()) throw Error()
    const action = await linkedCalDAV(db, { settings, active, signal, verify: store.verifyCaldav }, target, link.local)
    if ((await db.taskLinks.get(link.local))?.stamp !== link.stamp || !active()) throw Error()
    return action
  }
  async function inspect(link: TaskLink) {
    const action = await select(link)
    const result = await action.load()
    if (active()) show({ link, action, result })
  }
  async function deletion(link: TaskLink) {
    const action = await select(link)
    const evidence = await action.deletion()
    const { expected, value } = action
    if (
      !active() ||
      !(await overlays.confirm({
        signal,
        header: 'サーバーの削除を端末に反映しますか？',
        message: [
          settings.caldav?.origin,
          evidence.name,
          value.title,
          value.done ? '完了済み' : '未完了',
          value.due ?? '期限なし',
          expected.category,
          expected.urgent ? '緊急' : '通常',
          new Date(expected.createdAt).toLocaleString('ja-JP'),
          expected.imported ? '取り込み' : expected.sessionId ? '会話から作成' : '手入力',
          '削除記録を確認しました。端末から削除します。元には戻せません。',
        ].join('\n'),
        confirm: '端末から削除',
        destructive: true,
      }))
    )
      return
    await evidence.apply()
    if (active()) say('削除を端末に反映しました。')
  }
  async function abandon(link: TaskLink, label: string) {
    if (
      !link.write ||
      !(await overlays.confirm({
        signal,
        header: '未確認の記録を解除しますか？',
        message:
          label +
          '\nサーバー側で操作済みの可能性があります。解除しても元には戻りません。先にサーバーで確認してください。',
        confirm: '記録を解除',
        destructive: true,
      }))
    )
      return
    await clearCaldavWrite(
      db,
      { settings, active, signal, verify: store.verifyCaldav },
      generation,
      link.local,
      link.write.id,
    )
    if (active()) say('未確認の記録を解除しました。')
  }
  async function confirm(page: Preview, remove: boolean) {
    const { result, action } = page
    const apply = remove ? result.remove : result.apply
    if (!apply) throw Error()
    const recover = result.kind === 'recover'
    if (
      !(await overlays.confirm({
        signal,
        header: remove
          ? '端末とサーバーの両方から削除しますか？'
          : recover
            ? '照合結果を反映しますか？'
            : '変更を反映しますか？',
        message:
          settings.caldav?.origin +
          '\n' +
          result.name +
          '\n' +
          action.value.title +
          '\n' +
          (remove
            ? 'サーバーにある説明なども削除されます。元に戻せません。'
            : recover
              ? '再送せずに端末に反映します。'
              : '表示された変更案を両方に反映します。'),
        confirm: remove ? '両方から削除' : '反映する',
        destructive: remove,
      }))
    )
      return
    show(undefined)
    await apply()
    if (active()) say(remove ? '両方から削除しました。' : '変更結果を確認しました。')
  }
  return (
    <div ref={anchor}>
      <ion-button fill="clear" onClick={lock}>
        閉じる
      </ion-button>
      <Hint>
        接続先　<bdi style={{ overflowWrap: 'anywhere' }}>{settings.caldav?.origin}</bdi>
      </Hint>
      {busy && <Hint>確認中…</Hint>}
      {message && <Hint>{message}</Hint>}
      {preview ? (
        <>
          <Hint>
            リスト　<bdi>{preview.result.name}</bdi>
          </Hint>
          <Hint>前回の照合内容</Hint>
          <ion-item>
            <Summary value={preview.link.baseline} />
          </ion-item>
          <Hint>
            端末　{preview.action.expected.category}・{preview.action.expected.urgent ? '緊急' : '通常'}
          </Hint>
          <ion-item>
            <Summary value={preview.action.value} />
          </ion-item>
          <Hint>サーバーの内容</Hint>
          <ion-item>
            <Summary value={preview.result.incoming} />
          </ion-item>
          {preview.result.kind === 'same' && (
            <Hint>一致しています。削除できない場合は「タスクの取り込み」で一致を記録してください。</Hint>
          )}
          {preview.result.kind === 'conflict' && <Hint>変更が競合しています。両方の内容を確認してください。</Hint>}
          {preview.result.kind === 'updateLocal' && <Hint>「タスクの取り込み」で端末に反映できます。</Hint>}
          {preview.result.update && (
            <>
              <Hint>変更案</Hint>
              <ion-item>
                <Summary value={preview.result.update} />
              </ion-item>
            </>
          )}
          {preview.result.apply && (
            <ion-button disabled={busy} data-testid="dav-update" onClick={() => run(() => confirm(preview, false))}>
              {preview.result.kind === 'recover' ? '再送せずに照合を確定' : '変更を反映'}
            </ion-button>
          )}
          {preview.result.remove && (
            <ion-button
              disabled={busy}
              color="danger"
              data-testid="dav-delete"
              onClick={() => run(() => confirm(preview, true))}
            >
              両方から削除
            </ion-button>
          )}
          <ion-button disabled={busy} onClick={() => show(undefined)}>
            一覧に戻る
          </ion-button>
        </>
      ) : (
        <>
          <Hint>1件を選んで比較します。区別できない場合は中止してください。</Hint>
          {notice}
          {value?.length === 0 && <Hint>連携済みのタスクはありません。</Hint>}
          {value?.map(({ link, row }, i) => {
            const task = taskObservation(row)
            const release = (label: string) =>
              link.write && (
                <ion-button
                  data-testid={'dav-release-' + i}
                  disabled={busy}
                  color="danger"
                  onClick={() => run(() => abandon(link, label))}
                >
                  未確認の記録を解除
                </ion-button>
              )
            if (
              !row ||
              typeof task === 'string' ||
              !validSharedTask(task, settings) ||
              !validSharedTask(link.baseline, settings)
            )
              return (
                <div key={link.local}>
                  <Hint>
                    項目 {i + 1} の内容は表示できません。
                    {link.write && '未確認の操作があります。サーバーで確認してください。'}
                  </Hint>
                  {release('内容を表示できない項目 ' + (i + 1))}
                </div>
              )
            const changed = link.write && link.write.revision !== row.revision
            return (
              <div key={link.local}>
                <ion-item>
                  <Summary value={task} />
                </ion-item>
                <Hint>
                  {row.category}・{row.urgent ? '緊急' : '通常'}　{new Date(row.createdAt).toLocaleString('ja-JP')}
                </Hint>
                {link.write && (
                  <Hint>
                    {link.write.result === 'deleted'
                      ? '削除結果が未確認です。サーバーで確認してください。'
                      : '変更結果が未確認です。'}
                  </Hint>
                )}
                {changed && <Hint>端末で編集されたため照合できません。サーバーで確認してください。</Hint>}
                {!changed && link.write?.result !== 'deleted' && (
                  <ion-button disabled={busy} data-testid={'dav-compare-' + i} onClick={() => run(() => inspect(link))}>
                    {link.write ? '結果を照合' : '比較する'}
                  </ion-button>
                )}
                {!changed && row.revision === link.revision && (!link.write || link.write.result === 'deleted') && (
                  <ion-button
                    disabled={busy}
                    data-testid={'dav-evidence-' + i}
                    onClick={() => run(() => deletion(link))}
                  >
                    削除記録を確認
                  </ion-button>
                )}
                {release(task.title)}
              </div>
            )
          })}
        </>
      )}
    </div>
  )
}
