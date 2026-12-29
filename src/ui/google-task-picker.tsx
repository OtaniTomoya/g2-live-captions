import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { googleTasksClient } from '../calendar-connection'
import { googleTaskAccountCurrent } from '../google-task-account'
import { type ChoiceReview, commitChoice, reviewChoice } from '../google-task-choice'
import { googleTaskLists } from '../google-task-lists'
import { Hint } from './common'
import { useData, useEnv } from './env'
import { TaskChanges } from './google-task-changes'
import { TaskInbox } from './google-task-inbox'
import { TaskOutbox } from './google-task-outbox'
import { useRecords } from './people'
import { useExport } from './use-export'

type Result = Awaited<ReturnType<ReturnType<typeof googleTaskLists>>>
type Page = Exclude<Result, { error: string }>
const errors = {
  access: 'Googleの許可を確認し、連携し直してください。',
  changed: 'リストが変わりました。一覧を取得し直してください。',
  rate: '利用上限に達しました。時間をおいてください。',
  unavailable: '取得できません。通信環境を確認してください。',
  cancelled: '取得を中止しました。一覧を取得し直してください。',
  unsafe: '表示できない情報が含まれています。リスト名を確認してください。',
}
export function GoogleTaskPicker({ account }: { account: string }) {
  const { store } = useEnv()
  const { value, notice } = useRecords(
    async () => ((await googleTaskAccountCurrent(store.db, account)) ? reviewChoice(store.db, account) : null),
    undefined,
    true,
  )
  const [open, set] = useState(false)
  const [outbox, send] = useState<string>()
  const [changes, edit] = useState<string>()
  const [inbox, receive] = useState<string>()
  const [message, say] = useState('')
  return (
    <ion-list inset>
      <ion-list-header>同期先のリスト</ion-list-header>
      {notice}
      {value === null && <Hint>接続が無効になりました。連携を解除してから再度連携してください。</Hint>}
      {value && (
        <>
          <Hint>{value.list ? '選択済みです。一覧を取得すると現在のリストを確認できます。' : '未選択です。'}</Hint>
          {changes && value.generation === changes ? (
            <TaskChanges generation={changes} close={() => edit(undefined)} />
          ) : outbox && value.generation === outbox ? (
            <TaskOutbox generation={outbox} pending={value.pending} close={() => send(undefined)} />
          ) : inbox && value.generation === inbox ? (
            <TaskInbox generation={inbox} close={() => receive(undefined)} />
          ) : open ? (
            <Picker
              review={value}
              close={() => set(false)}
              done={(text) => {
                set(false)
                say(text)
              }}
            />
          ) : (
            <>
              {value.generation && value.links.length > 0 && (
                <ion-button
                  expand="block"
                  data-testid="tasks-linked"
                  onClick={() => {
                    say('')
                    edit(value.generation)
                  }}
                >
                  連携済みのタスク
                </ion-button>
              )}
              {value.generation && (
                <ion-button
                  expand="block"
                  data-testid="tasks-outbox"
                  onClick={() => {
                    say('')
                    send(value.generation)
                  }}
                >
                  {value.pending ? '未確認の送信を調べる' : 'Googleに新規作成'}
                </ion-button>
              )}
              {value.generation && (
                <ion-button
                  expand="block"
                  data-testid="tasks-inbox"
                  onClick={() => {
                    say('')
                    receive(value.generation)
                  }}
                >
                  タスクの取り込み
                </ion-button>
              )}
              <ion-button
                expand="block"
                data-testid="lists-open"
                onClick={() => {
                  say('')
                  set(true)
                }}
              >
                リストの設定
              </ion-button>
            </>
          )}
        </>
      )}
      {value && message && <Hint>{message}</Hint>}
    </ion-list>
  )
}
function Picker({ review, close, done }: { review: ChoiceReview; close: () => void; done: (text: string) => void }) {
  const { store, overlays } = useEnv()
  const { settings } = useData()
  const { active, signal, anchor, lock } = useExport(settings, close, () => {})
  const start = useRef(settings)
  useLayoutEffect(() => {
    if (start.current !== settings) lock()
  }, [settings])
  const [page, show] = useState<Page>()
  const [message, say] = useState('')
  const [busy, wait] = useState(false)
  const running = useRef(false)
  const client = googleTasksClient(store)
  const { account } = review
  const current = () => active() && !settings.privateMode && settings.googleTasks?.generation === account
  async function verified() {
    const record = settings.googleTasks
    return current() && !!record && (await store.verifyCalendar(record, 'googleTasks')) && current()
  }
  async function run(job: () => Promise<void>) {
    if (running.current || !current()) return
    running.current = true
    wait(true)
    say('')
    try {
      await job()
    } catch {
      if (current()) {
        show(undefined)
        say('処理できませんでした。連携状態とリストを確認してください。')
      }
    } finally {
      running.current = false
      if (current()) wait(false)
    }
  }
  function failed(error: keyof typeof errors) {
    if (error === 'access') client.rejectAccess()
    show(undefined)
    say(errors[error])
  }
  async function load(next?: Page['next']) {
    if (!(await verified())) throw Error()
    let fetchPage = next
    if (!fetchPage) {
      const token = await client.token(signal)
      fetchPage = googleTaskLists({
        account,
        token,
        settings,
        signal,
        current: () => current() && client.validAccess(token),
      })
    }
    const result = await fetchPage()
    if (!current()) return
    if ('error' in result) return failed(result.error)
    if (!(await verified())) throw Error()
    show(result)
  }
  async function choose(item: Page['items'][number] | null) {
    if (item?.matches(review.list)) return
    const warning = review.list
      ? '対応付け' +
        review.links.length +
        '件と未確認の処理' +
        review.unresolved +
        '件の記録を消します。端末とGoogleのタスクは残ります。再取り込みで重複することがあります。'
      : 'タスクはまだ送信しません。'
    if (
      !(await overlays.confirm({
        header: item ? '一覧の' + item.position + '番を選びますか？' : 'リストの選択を解除しますか？',
        message: warning,
        confirm: item ? '選択する' : '解除する',
        destructive: !!review.list,
        signal,
      })) ||
      !current()
    )
      return
    if (item && !(await verified())) throw Error()
    const choice = item ? await item.confirm() : null
    if (!current()) return
    if (choice && 'error' in choice) return failed(choice.error)
    if (choice && !(await verified())) throw Error()
    await commitChoice(store.db, review, choice, current)
    if (current()) done(choice ? 'リストを選択しました。' : '選択を解除しました。')
  }
  return (
    <div ref={anchor}>
      <ion-button disabled={busy} data-testid="lists-load" onClick={() => run(() => load())}>
        {page ? '最初から取得' : '一覧を取得'}
      </ion-button>
      {review.list && (
        <ion-button disabled={busy} color="danger" data-testid="lists-clear" onClick={() => run(() => choose(null))}>
          選択を解除
        </ion-button>
      )}
      <ion-button fill="clear" onClick={lock}>
        閉じる
      </ion-button>
      {busy && <Hint>処理中…</Hint>}
      {message && <Hint>{message}</Hint>}
      {page && (
        <>
          {review.list && !page.items.some((item) => item.matches(review.list)) && (
            <Hint>選択中のリストはこのページでは確認できません。</Hint>
          )}
          {!page.items.length && <Hint>このページにリストはありません。</Hint>}
          {page.items.map((item) => (
            <ion-item
              key={item.position}
              button
              disabled={busy || item.matches(review.list)}
              data-testid={'list-' + item.position}
              onClick={() => run(() => choose(item))}
            >
              <ion-label class="ion-text-wrap" style={{ overflowWrap: 'anywhere' }}>
                {item.position}. <bdi style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{item.title}</bdi>
                {item.matches(review.list) && '（選択中）'}
              </ion-label>
            </ion-item>
          ))}
          {page.incomplete && <Hint>取得上限のため、表示できないリストがあります。</Hint>}
          {page.next && (
            <ion-button disabled={busy} data-testid="lists-next" onClick={() => run(() => load(page.next))}>
              次のページ
            </ion-button>
          )}
        </>
      )}
    </div>
  )
}
