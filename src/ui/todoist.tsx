import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { discoverTasks } from '../caldav-discovery'
import {
  caldavKeyConflict,
  caldavPassword,
  containsStoredKey,
  type Settings,
  todoistKeyConflict,
  todoistToken,
} from '../config'
import { caldavAccount } from '../personal-task-account'
import { caldavOrigin } from '../providers'
import { reviewChoice } from '../task-choice'
import { todoistCurrent } from '../todoist-account'
import { probeTodoist } from '../todoist-projects'
import { CaldavLinked } from './caldav-linked'
import { CaldavOutbox } from './caldav-outbox'
import { evChecked, evValue, Hint, Page } from './common'
import { useData, useEnv } from './env'
import { useRecords } from './people'
import { TaskInbox } from './task-inbox'
import { TaskOutbox } from './task-outbox'
import { Picker } from './task-picker'
import { TodoistLinked } from './todoist-linked'
import { useExport } from './use-export'

const errors = {
  access: 'トークンが拒否されました。Todoistの設定で確認してください。',
  rate: '利用上限に達しました。時間をおいてください。',
  unsafe: 'トークンまたは接続先の情報を確認してください。',
  unavailable: '通信できません。接続環境を確認してください。',
  changed: 'プロジェクトが変わりました。やり直してください。',
  cancelled: '設定が変わったため中断しました。アプリを開き直してください。',
}
export function TodoistPage({ caldav = false }: { caldav?: boolean }) {
  const { settings } = useData()
  const { controller } = useEnv()
  const [editing, set] = useState<Settings>()
  const account = caldav ? settings.caldav : settings.todoist
  const site = caldavOrigin()
  const attr = caldav ? 'data-caldav' : 'data-todoist'
  return (
    <Page title={caldav ? 'CalDAV タスク' : 'Todoist'} back>
      <ion-list inset>
        <ion-list-header>{caldav ? 'タスク専用アカウント' : '個人アカウント'}</ion-list-header>
        {account ? (
          <Status
            caldav={caldav}
            wrongSite={caldav && site !== settings.caldav?.origin}
            key={account.generation}
            generation={account.generation}
          />
        ) : (
          <Hint>未連携です。</Hint>
        )}
        {controller.demo ? (
          <Hint>デモでは連携できません。</Hint>
        ) : caldav && !site && !account ? (
          <Hint>専用の接続先が設定されていません。</Hint>
        ) : settings.privateMode && !account ? (
          <Hint>プライベートモード中は連携できません。</Hint>
        ) : editing === settings ? (
          <Editor caldav={caldav} site={site} settings={settings} close={() => set(undefined)} />
        ) : (
          <ion-button
            expand="block"
            fill="outline"
            {...{ [attr]: account ? 'disconnect' : 'setup' }}
            onClick={() => set(settings)}
          >
            {account ? '連携を解除する' : '連携を設定する'}
          </ion-button>
        )}
      </ion-list>
      {caldav &&
        account &&
        settings.caldav?.origin === site &&
        !settings.privateMode &&
        !controller.demo &&
        editing !== settings && <CaldavLists key={account.generation} account={account.generation} />}
      {!caldav && account && !settings.privateMode && !controller.demo && editing !== settings && (
        <Projects key={account.generation} account={account.generation} />
      )}
    </Page>
  )
}
function Status({ generation, caldav, wrongSite }: { generation: string; caldav: boolean; wrongSite: boolean }) {
  const { store } = useEnv()
  const { value, notice } = useRecords(
    () => (caldav ? caldavAccount.current : todoistCurrent)(store.db, generation),
    undefined,
    true,
  )
  return (
    <>
      {notice}
      <Hint>
        {value === undefined
          ? '連携情報を確認しています。'
          : value && !wrongSite
            ? '連携済みです。'
            : '連携が無効です。解除してから連携し直してください。'}
      </Hint>
    </>
  )
}
function Editor({
  settings,
  close,
  caldav,
  site,
}: {
  settings: Settings
  close: () => void
  caldav: boolean
  site: string | undefined
}) {
  const attr = caldav ? 'data-caldav' : 'data-todoist'
  const { store } = useEnv()
  const { anchor, active, signal, lock } = useExport(settings, close, () => {})
  const draft = useRef('')
  const input = useRef<HTMLIonInputElement | null>(null)
  function clear() {
    draft.current = ''
    if (input.current) input.current.value = ''
  }
  const running = useRef(false)
  const [busy, setBusy] = useState(false)
  const [valid, validate] = useState(false)
  const [agreed, agree] = useState(false)
  const [message, say] = useState('')
  const remove = caldav ? !!settings.caldav : !!settings.todoist
  useLayoutEffect(() => clear, [])
  async function perform() {
    if (!active() || running.current || (!remove && (!agreed || !valid || settings.privateMode))) return
    running.current = true
    setBusy(true)
    const token = draft.current
    clear()
    agree(false)
    validate(false)
    say('')
    try {
      const generation = crypto.randomUUID()
      if (caldav) {
        if (!remove) {
          if (!site || site !== caldavOrigin() || caldavKeyConflict(token, settings))
            return say('接続先と専用パスワードを確認してください。')
          let failed = false
          const result = await discoverTasks({
            origin: site,
            password: token,
            active,
            signal,
            unsafe: (v) => containsStoredKey(v, settings),
            authorized: () =>
              store.verifyCaldav(settings).catch(() => {
                failed = true
                return false
              }),
          })
          if (!active()) return
          if ('error' in result) {
            say(
              failed
                ? '端末の設定を読み取れません。アプリを開き直してください。'
                : result.error === 'access'
                  ? '専用パスワードまたは権限を確認してください。'
                  : result.error === 'cancelled'
                    ? errors.cancelled
                    : result.error === 'unsafe'
                      ? '専用パスワードと接続先を確認してください。'
                      : '通信環境とサーバーの応答を確認してください。',
            )
            return
          }
        }
        await store.updateCaldav(settings, remove ? null : { generation, apiKey: token, origin: site! }, active)
        return
      }
      if (!remove) {
        let readFailed = false
        const result = await probeTodoist({
          settings,
          token,
          account: generation,
          signal,
          current: active,
          verifyTodoist: async (expected) =>
            store.verifyTodoist(expected).catch(() => {
              readFailed = true
              return false
            }),
        })
        if (!active()) return
        if ('error' in result) {
          say(readFailed ? '端末の設定を読み取れません。アプリを開き直してください。' : errors[result.error])
          return
        }
      }
      await store.updateTodoist(settings, remove ? null : { generation, apiKey: token }, active)
    } catch {
      if (active())
        say('保存状況を確認できません。アプリを開き直し、連携情報が残っている場合は解除してからやり直してください。')
    } finally {
      running.current = false
      if (active()) setBusy(false)
    }
  }
  return (
    <div ref={anchor}>
      {remove ? (
        <Hint>
          {caldav
            ? 'この端末のパスワード、リストの選択、タスクの対応付けを削除します。未確認の操作は照合できなくなります。端末とサーバーのタスクは残ります。専用パスワードはサーバーで別途失効させてください。'
            : 'この端末のトークンとプロジェクトの選択、タスクの対応付けを削除します。結果が未確認の操作は照合できなくなります。端末とTodoistのタスクは残ります。トークンはTodoistで別途失効させてください。'}
        </Hint>
      ) : (
        <>
          {caldav ? (
            <Hint>
              接続先は {site} です。タスク専用アカウント g2
              のパスワードはタスクの読み書き・削除に使えるため、他のサービスと共有しないでください。接続確認ではリスト名と種類を取得し、成功すると専用パスワードをこの端末に保存します。
            </Hint>
          ) : (
            <Hint>
              個人用APIトークンは選んだプロジェクト以外のタスクも読み書き・削除できる強い権限を持ちます。接続確認で
              api.todoist.com
              からプロジェクト一覧を取得し、成功するとトークンをこの端末に保存します。失効はTodoistで行ってください。
            </Hint>
          )}{' '}
          {!busy && (
            <>
              <ion-item>
                <ion-input
                  ref={input}
                  {...{ [attr]: 'token' }}
                  label={caldav ? '専用パスワード' : '個人用APIトークン'}
                  labelPlacement="stacked"
                  type="password"
                  autocomplete="off"
                  autocorrect="off"
                  autocapitalize="off"
                  spellcheck={false}
                  onPaste={(event: ClipboardEvent) => {
                    if (!event.clipboardData || /[\r\n]/.test(event.clipboardData.getData('text/plain'))) {
                      event.preventDefault()
                      clear()
                      agree(false)
                      validate(false)
                      say(
                        caldav
                          ? '改行を含めずに専用パスワードを貼り付けてください。'
                          : '改行を含めずにトークンだけを貼り付けてください。',
                      )
                    }
                  }}
                  onionInput={(e: Event) => {
                    if (!active() || running.current) return
                    const value = evValue(e)
                    const ok = caldav
                      ? caldavPassword.safeParse(value).success && !caldavKeyConflict(value, settings)
                      : todoistToken.safeParse(value).success && !todoistKeyConflict(value, settings)
                    draft.current = ok ? value : ''
                    validate(ok)
                    agree(false)
                    say(
                      !value || ok
                        ? ''
                        : caldav
                          ? '他の連携に使っていない g2cal_ で始まる49文字の専用パスワードを入力してください。'
                          : '他の連携に使っていない半角英数字32〜128文字のトークンを入力してください。',
                    )
                  }}
                />
              </ion-item>
              <ion-item>
                <ion-checkbox
                  checked={agreed}
                  disabled={!valid}
                  {...{ [attr]: 'consent' }}
                  onionChange={(e: Event) => {
                    if (active() && !running.current && valid) agree(evChecked(e))
                  }}
                >
                  <span style={{ whiteSpace: 'normal' }}>権限を理解し、接続確認と端末への保存に同意します</span>
                </ion-checkbox>
              </ion-item>
            </>
          )}
        </>
      )}
      {message && <Hint>{message}</Hint>}
      <ion-button
        expand="block"
        {...{ [attr]: remove ? 'forget' : 'connect' }}
        color={remove ? 'danger' : 'primary'}
        disabled={busy || (!remove && (!valid || !agreed))}
        onClick={() => void perform()}
      >
        {busy ? '処理中…' : remove ? '確認して解除' : '確認して連携'}
      </ion-button>
      <ion-button fill="clear" onClick={lock}>
        キャンセル
      </ion-button>
    </div>
  )
}

function Projects({ account }: { account: string }) {
  const { store } = useEnv()
  const { value, notice } = useRecords(
    async () => ((await todoistCurrent(store.db, account)) ? reviewChoice(store.db, account, 'todoist') : null),
    undefined,
    true,
  )
  const [open, set] = useState(false)
  const [outbox, send] = useState<string>()
  const [compare, selectComparison] = useState<string>()
  const [removal, remove] = useState<string>()
  const [inbox, receive] = useState<string>()
  const [message, say] = useState('')
  if (!value) return notice
  return (
    <ion-list inset>
      <ion-list-header>個人用プロジェクト</ion-list-header>
      <Hint>{value.list ? '選択済みです。一覧で選択中のプロジェクトを確認できます。' : '未選択です。'}</Hint>
      {compare && compare === value.generation ? (
        <TodoistLinked compare generation={compare} close={() => selectComparison(undefined)} />
      ) : removal && removal === value.generation ? (
        <TodoistLinked generation={removal} close={() => remove(undefined)} />
      ) : outbox && outbox === value.generation ? (
        <TaskOutbox service="todoist" generation={outbox} pending={value.pending} close={() => send(undefined)} />
      ) : inbox && inbox === value.generation ? (
        <TaskInbox service="todoist" generation={inbox} close={() => receive(undefined)} />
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
              data-testid="tasks-compare"
              onClick={() => {
                say('')
                selectComparison(value.generation)
              }}
            >
              連携済みのタスクを比較
            </ion-button>
          )}
          {value.generation && value.links.length > 0 && (
            <ion-button
              expand="block"
              data-testid="tasks-removal"
              onClick={() => {
                say('')
                remove(value.generation)
              }}
            >
              Todoist 側の削除を確認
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
              {value.pending ? '未確認の送信を確認' : 'タスクの送信'}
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
            プロジェクトの設定
          </ion-button>
        </>
      )}
      {message && <Hint>{message}</Hint>}
    </ion-list>
  )
}
function CaldavLists({ account }: { account: string }) {
  const { store } = useEnv()
  const { value, notice } = useRecords(
    async () =>
      !(await store.db.deletion.count()) && (await caldavAccount.current(store.db, account))
        ? reviewChoice(store.db, account, 'caldav')
        : null,
    undefined,
    true,
  )
  const [open, set] = useState(false)
  const [linked, compare] = useState<string>()
  const [outbox, send] = useState<string>()
  const [inbox, receive] = useState<string>()

  const [message, say] = useState('')
  if (!value) return notice
  return (
    <ion-list inset>
      <ion-list-header>タスク専用リスト</ion-list-header>
      <Hint>{value.list ? '選択済みです。一覧で確認できます。' : '未選択です。'}</Hint>
      {linked && linked === value.generation ? (
        <CaldavLinked key={linked} generation={linked} close={() => compare(undefined)} />
      ) : outbox && outbox === value.generation ? (
        <CaldavOutbox key={outbox} generation={outbox} pending={value.pending} close={() => send(undefined)} />
      ) : inbox && inbox === value.generation ? (
        <TaskInbox key={inbox} generation={inbox} service="caldav" close={() => receive(undefined)} />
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
          {value.generation && value.links.length > 0 && (
            <ion-button
              expand="block"
              data-testid="dav-linked"
              onClick={() => {
                say('')
                compare(value.generation)
              }}
            >
              {value.unresolved > Number(!!value.pending) ? '連携済みの変更を確認' : '連携済みのタスクを比較'}
            </ion-button>
          )}
          {value.generation && (
            <ion-button
              expand="block"
              data-testid="dav-outbox"
              onClick={() => {
                say('')
                send(value.generation)
              }}
            >
              {value.pending ? '作成結果が未確認です' : 'タスクの送信'}
            </ion-button>
          )}
          {value.generation && !value.pending && (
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
        </>
      )}
      {message && <Hint>{message}</Hint>}
    </ion-list>
  )
}
