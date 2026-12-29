import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import {
  availableCalendar,
  calendarClient,
  confirmation,
  driveClient,
  googleTasksClient,
  oneDriveClient,
} from '../calendar-connection'
import { driveOrigin, oneDriveOrigin, tasksOrigin } from '../providers'
import { evValue, Hint, Page } from './common'
import { useData, useEnv } from './env'
import { GoogleTaskPicker } from './google-task-picker'

export function CalendarPage({
  drive = false,
  microsoft = false,
  tasks = false,
}: {
  tasks?: boolean
  drive?: boolean
  microsoft?: boolean
}) {
  const provider = microsoft ? 'Microsoft' : 'Google'
  const manual = provider + 'アカウントでこのアプリのアクセス許可を取り消してください。'
  const service = tasks ? 'googleTasks' : microsoft ? 'onedrive' : drive ? 'drive' : 'calendar'
  const { store, controller, nav, overlays } = useEnv()
  const { settings } = useData()
  const calendar = settings[service]
  const restricted = (drive || microsoft || tasks) && settings.privateMode
  const client = tasks
    ? googleTasksClient(store)
    : microsoft
      ? oneDriveClient(store)
      : drive
        ? driveClient(store)
        : calendarClient(store)
  const origin = tasks ? tasksOrigin() : microsoft ? oneDriveOrigin() : drive ? driveOrigin() : availableCalendar()
  const [pair, setPair] = useState<Awaited<ReturnType<typeof client.begin>>>()
  const [code, type] = useState('')
  const [message, say] = useState('')
  const [busy, setBusy] = useState(false)
  const job = useRef<AbortController | null>(null)
  const submitting = useRef(false)
  const committing = useRef(false)
  const mounted = useRef(true)
  function cancel(message: string) {
    job.current?.abort()
    submitting.current = false
    job.current = null
    client.cancel()
    setBusy(false)
    setPair(undefined)
    type('')
    say(message)
  }
  useLayoutEffect(() => {
    if (restricted && !calendar && !committing.current && job.current) cancel('プライベート中は連携できません。')
  }, [restricted, calendar])
  function expired() {
    if (pair && !pair.current()) {
      cancel('コードの期限が切れました。最初からやり直してください。')
      return true
    }
    return false
  }
  useLayoutEffect(() => {
    mounted.current = true
    const stop = () => {
      if (!committing.current) cancel('連携を中止しました。')
    }
    const off = nav.subscribe(() => {
      if (nav.current() !== 'settings' && job.current) stop()
    })
    return () => {
      mounted.current = false
      off()
      if (job.current) stop()
    }
  }, [])
  useLayoutEffect(() => {
    if (!pair || busy) return
    const timer = setTimeout(expired, Math.max(0, pair.remaining()) + 1)
    window.addEventListener('pageshow', expired)
    document.addEventListener('visibilitychange', expired)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('pageshow', expired)
      document.removeEventListener('visibilitychange', expired)
    }
  }, [pair, busy])
  async function run() {
    if (
      submitting.current ||
      busy ||
      !store.active() ||
      nav.current() !== 'settings' ||
      controller.demo ||
      (restricted && !calendar) ||
      expired() ||
      (pair && !confirmation.safeParse(code).success)
    )
      return
    if (job.current && (!pair || job.current.signal.aborted)) return
    const task = job.current ?? new AbortController()
    if (!job.current) {
      const stop = () => {
        if (job.current === task && !committing.current) cancel('連携を中止しました。')
      }
      const exit = controller.historySignal
      if (exit?.aborted) return
      exit?.addEventListener('abort', stop, { once: true, signal: task.signal })
    }
    submitting.current = true
    job.current = task
    setBusy(true)
    say(calendar ? '解除を確認しています…' : pair ? '連携しています…' : 'コードを取得しています…')
    try {
      if (calendar) {
        if (
          !(await overlays.confirm({
            header: tasks
              ? 'Google Tasksの連携を解除しますか'
              : microsoft
                ? 'OneDriveの連携を解除しますか'
                : drive
                  ? 'ドライブの連携を解除しますか'
                  : 'カレンダーの連携を解除しますか',
            message: tasks
              ? 'リストの選択と紐付けを消し、Googleの許可を取り消します。端末とGoogleのタスクは残ります。送信済みの変更は取り消せません。再取り込みで重複することがあります。'
              : microsoft
                ? '端末の連携情報を消します。保存した文書は残ります。' + manual
                : drive
                  ? 'スマホの連携情報を消し、Googleの許可を取り消します。保存した文書は残ります。'
                  : 'スマホの連携情報と予定を消し、Googleの許可を取り消します。元の予定は消えません。',
            confirm: '解除する',
            destructive: true,
          }))
        ) {
          say('')
          return
        }
        if (task.signal.aborted || calendar.generation !== store.get().settings[service]?.generation) return
        committing.current = true
        say('解除しています…')
        const { revoked, cleared } = await client.disconnect()
        const result =
          '連携を解除しました。' +
          (revoked ? '' : manual) +
          (cleared ? '' : '端末の予定を消せませんでした。データを削除してください。')
        if ((!mounted.current || nav.current() !== 'settings') && store.active()) overlays.toast(result)
        else say(result)
      } else if (pair) {
        await client.finish(code, task.signal, () => {
          committing.current = true
          say('連携情報を保存しています。保存中は中止できません。')
        })
        if (!task.signal.aborted) {
          setPair(undefined)
          type('')
          say('連携しました。')
          if (store.active() && (!mounted.current || nav.current() !== 'settings'))
            overlays.toast(
              tasks
                ? 'Google Tasksを連携しました。'
                : microsoft
                  ? 'OneDriveを連携しました。'
                  : drive
                    ? 'ドライブを連携しました。'
                    : 'カレンダーを連携しました。',
            )
        }
      } else {
        const next = await client.begin(task.signal)
        if (!task.signal.aborted) {
          setPair(next)
          say('')
        }
      }
    } catch {
      if (committing.current && store.active())
        overlays.toast((calendar ? '解除できませんでした。' : '連携情報を保存できませんでした。') + manual, 'danger')
      if (!task.signal.aborted)
        cancel(
          calendar
            ? '解除できませんでした。保存状態を確認して再試行してください。'
            : pair
              ? '連携を確認できませんでした。許可した場合は' + manual + '最初からやり直してください。'
              : '連携を開始できませんでした。通信環境と端末の時計を確認してください。',
        )
    } finally {
      committing.current = false
      if (job.current === task) {
        submitting.current = false
        setBusy(false)
        if (calendar || pair) {
          job.current = null
          task.abort()
        }
      }
    }
  }
  const blocked = controller.demo || !origin || restricted
  return (
    <Page
      title={tasks ? 'Google Tasks' : microsoft ? 'OneDrive' : drive ? 'Google ドライブ' : 'Google カレンダー'}
      back={true}
    >
      {tasks ? (
        <>
          <Hint>
            Google Tasks
            のすべてのリストで、タスクの読み取り・作成・編集・削除を許可します。許可する前にブラウザでアカウントを確認してください。
          </Hint>
          <Hint>
            連携しただけではタスクを送信しません。リストを選ぶと、1件ずつ端末に取り込んだりGoogleに新規作成したりできます。
          </Hint>
          {restricted && <Hint>プライベート中は新たに連携できません。</Hint>}
          {calendar && <Hint>認証や保存が中断した場合は、連携を解除してから再度連携してください。</Hint>}
          {calendar && !blocked && !busy && (
            <GoogleTaskPicker key={calendar.generation} account={calendar.generation} />
          )}
        </>
      ) : microsoft ? (
        <>
          <Hint>
            会話の要約をWord文書にするため、OneDriveのこのアプリ専用フォルダーで読み書きを許可します。連携だけで会話は送信されません。許可する前にブラウザで保存先のアカウントを確認してください。職場や学校では管理者の承認が必要な場合があります。
          </Hint>
          <Hint>連携の解除や端末データの削除後もMicrosoftの許可が残ります。{manual}</Hint>
          {calendar && <Hint>許可が失効した場合は、連携を解除してもう一度連携してください。</Hint>}
          {restricted && <Hint>プライベート中は新たに連携できません。</Hint>}
        </>
      ) : drive ? (
        <>
          <Hint>
            会話の要約をGoogle
            ドキュメントに保存するための連携です。このアプリで使うファイルの表示・編集・作成・削除を許可します。アプリからは会話ごとの文書を作成・更新し、削除は行いません。連携するだけで会話は送信されません。
          </Hint>
          {restricted && <Hint>プライベート中は新たに連携できません。</Hint>}
        </>
      ) : (
        <>
          <Hint>
            本人のメインカレンダーから今日と続く14日分の予定を読み取ります。グラスで別の期間を開くと、最大42日分の件名と日時を追加で読み取ります。変更はできません。予定の一覧は当日限りで、アプリを閉じると消えます。
          </Hint>
          <Hint>
            会話開始時に開催中か10分以内に始まる予定があれば、件名・説明・参加者の表示名をグラスの準備メモに使い、自動ヒントのために設定したAIへ送ります。保存する会話では、復元用のメモを当日限り端末に残します。
          </Hint>
        </>
      )}
      <Hint>
        組織の管理者が連携を制限している場合があります。{!microsoft && 'テスト公開中は7日ごとに再認証が必要です。'}
      </Hint>
      {controller.demo ? (
        <Hint>デモでは連携できません。</Hint>
      ) : !origin ? (
        <Hint>連携には認証サービスを登録した専用ビルドと安全なHTTPS接続が必要です。</Hint>
      ) : null}
      {calendar ? (
        <>
          <Hint>
            {calendar.origin === origin
              ? '連携情報を保存済みです。'
              : '以前の接続先を使えません。連携を解除してください。'}
          </Hint>
          <ion-button
            expand="block"
            color="danger"
            disabled={busy || controller.demo}
            onClick={run}
            data-testid={service + '-remove'}
          >
            連携を解除
          </ion-button>
        </>
      ) : (
        !blocked && (
          <>
            <Hint>
              許可した後に連携を中止した場合は{provider}
              アカウントで許可を取り消してください。自分で連携を開始した場合だけ、スマホの標準ブラウザに次のアドレスを手入力してください。コードは人に教えないでください。
            </Hint>
            <Hint>
              <span style={{ overflowWrap: 'anywhere' }}>{origin}/connect</span>
            </Hint>
            {pair ? (
              <>
                <Hint>
                  5分以内にブラウザで次のコードを入力し、{provider}で許可してください。
                  {microsoft && '許可後55秒以内、かつ開始から5分以内に確認コードを入力して連携を完了してください。'}
                  アプリを閉じると最初からやり直しになります。
                </Hint>
                <ion-list inset={true}>
                  <ion-item>
                    <ion-label>{pair.code}</ion-label>
                  </ion-item>
                  <ion-item>
                    <ion-input
                      label="ブラウザの確認コード（8文字）"
                      labelPlacement="stacked"
                      autocomplete="off"
                      value={code}
                      disabled={busy}
                      data-field={service + 'Code'}
                      onionInput={(e: Event) => {
                        if (!expired()) type(evValue(e).trim().toUpperCase())
                      }}
                    />
                  </ion-item>
                </ion-list>
              </>
            ) : null}
            <ion-button
              expand="block"
              disabled={busy || (!!pair && !confirmation.safeParse(code).success)}
              onClick={run}
              data-testid={service + '-submit'}
            >
              {pair ? '確認して連携' : '連携を開始'}
            </ion-button>
            {!committing.current && (pair || busy) && (
              <ion-button
                fill="clear"
                disabled={!!pair && busy}
                onClick={() => cancel('連携を中止しました。')}
                data-testid={service + '-cancel'}
              >
                中止
              </ion-button>
            )}
          </>
        )
      )}
      {message && <Hint>{message}</Hint>}
    </Page>
  )
}
