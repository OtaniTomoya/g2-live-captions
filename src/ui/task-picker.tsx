import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { discoverTasks } from '../caldav-discovery'
import { googleTasksClient } from '../calendar-connection'
import { containsStoredKey } from '../config'
import { googleTaskLists } from '../google-task-lists'
import { type ChoiceReview, commitChoice } from '../task-choice'
import { todoistProjects } from '../todoist-projects'
import { Hint } from './common'
import { useData, useEnv } from './env'
import { useExport } from './use-export'

type Result = Awaited<ReturnType<ReturnType<typeof googleTaskLists>>>
type Page = Exclude<Result | Awaited<ReturnType<ReturnType<typeof todoistProjects>>>, { error: string }>
function failures(provider: string, label: string) {
  return {
    access: provider + 'の許可を確認し、連携し直してください。',
    changed: label + 'が変わりました。一覧を取得し直してください。',
    rate: '利用上限に達しました。時間をおいてください。',
    unavailable: '取得できません。通信環境を確認してください。',
    cancelled: '取得を中止しました。一覧を取得し直してください。',
    unsafe: '表示できない情報が含まれています。' + label + '名を確認してください。',
  }
}
export function Picker({
  review,
  close,
  done,
}: {
  review: ChoiceReview
  close: () => void
  done: (text: string) => void
}) {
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
  const todoist = review.service === 'todoist'
  const caldav = review.service === 'caldav'
  const provider = caldav ? 'CalDAV' : todoist ? 'Todoist' : 'Google'
  const label = todoist ? 'プロジェクト' : 'リスト'
  const errors = failures(provider, label)
  const client = todoist || caldav ? undefined : googleTasksClient(store)
  const { account } = review
  const current = () =>
    active() &&
    !settings.privateMode &&
    (caldav ? settings.caldav : todoist ? settings.todoist : settings.googleTasks)?.generation === account
  async function verified() {
    if (caldav) return current() && (await store.verifyCaldav(settings, review)) && current()
    if (todoist) return current() && (await store.verifyTodoist(settings)) && current()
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
        say('処理できませんでした。連携状態と' + label + 'を確認してください。')
      }
    } finally {
      running.current = false
      if (current()) wait(false)
    }
  }
  function failed(error: keyof typeof errors) {
    if (error === 'access') client?.rejectAccess()
    show(undefined)
    say(errors[error])
  }
  async function load(next?: Page['next']) {
    if (!(await verified())) throw Error()
    if (caldav) {
      const row = settings.caldav
      if (!row) throw Error()
      const read = (list?: string) =>
        discoverTasks(
          {
            origin: row.origin,
            password: row.apiKey,
            signal,
            active: current,
            authorized: verified,
            unsafe: (v) => containsStoredKey(v, settings),
          },
          list,
        )
      const result = await read()
      if (!current()) return
      if ('error' in result) return failed(result.error === 'failed' ? 'unavailable' : result.error)
      const items = result.lists.map(({ id, name, position }) => ({
        position,
        title: name,
        matches: (selected?: string) => selected === id,
        async confirm() {
          const fresh = await read(id)
          if ('error' in fresh) return { error: fresh.error === 'failed' ? ('changed' as const) : fresh.error }
          if (fresh.lists[0]?.name !== name || fresh.lists[0].id !== id) return { error: 'changed' as const }
          return { account, list: id }
        },
      }))
      show({ items, incomplete: false, unsupported: 0 })
      return
    }
    let fetchPage = next
    if (!fetchPage && !client) {
      if (!settings.todoist) throw Error()
      fetchPage = todoistProjects({
        account,
        token: settings.todoist.apiKey,
        settings,
        signal,
        current,
        verifyTodoist: store.verifyTodoist,
      })
    } else if (!fetchPage && client) {
      const token = await client.token(signal)
      fetchPage = googleTaskLists({
        account,
        token,
        settings,
        signal,
        current: () => current() && client.validAccess(token),
      })
    }
    if (!fetchPage) throw Error()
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
        '件の記録を消します。端末と' +
        provider +
        'のタスクは残ります。再取り込みで重複することがあります。'
      : 'タスクはまだ送信しません。'
    if (
      !(await overlays.confirm({
        header: item ? '一覧の' + item.position + '番を選びますか？' : label + 'の選択を解除しますか？',
        message: warning,
        confirm: item ? '選択する' : '解除する',
        destructive: !!review.list,
        signal,
      })) ||
      !current()
    )
      return
    if ((item || todoist || caldav) && !(await verified())) throw Error()
    const choice = item ? await item.confirm() : null
    if (!current()) return
    if (choice && 'error' in choice) return failed(choice.error)
    if (choice && !(await verified())) throw Error()
    await commitChoice(store.db, review, choice, current)
    if (current()) done(choice ? label + 'を選択しました。' : '選択を解除しました。')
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
      {page && caldav && (
        <Hint>
          タスク専用リストだけを表示します。同名で区別できない場合はサーバーで名前を変更して再取得してください。
        </Hint>
      )}
      {page && (
        <>
          {'unsupported' in page && page.unsupported > 0 && (
            <Hint>このページで共有などの対象外のプロジェクトを{page.unsupported}件除外しました。</Hint>
          )}
          {review.list && !page.items.some((item) => item.matches(review.list)) && (
            <Hint>選択中の{label}はこのページでは確認できません。</Hint>
          )}
          {!page.items.length && <Hint>このページに{label}はありません。</Hint>}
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
          {page.incomplete && <Hint>取得上限のため、表示できない{label}があります。</Hint>}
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
