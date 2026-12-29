import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { type Settings, todoistKeyConflict, todoistToken } from '../config'
import { reviewChoice } from '../task-choice'
import { todoistCurrent } from '../todoist-account'
import { probeTodoist } from '../todoist-projects'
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
export function TodoistPage() {
  const { settings } = useData()
  const { controller } = useEnv()
  const [editing, set] = useState<Settings>()
  const account = settings.todoist
  return (
    <Page title="Todoist" back>
      <ion-list inset>
        <ion-list-header>個人アカウント</ion-list-header>
        {account ? <Status key={account.generation} generation={account.generation} /> : <Hint>未連携です。</Hint>}
        {controller.demo ? (
          <Hint>デモでは連携できません。</Hint>
        ) : settings.privateMode && !account ? (
          <Hint>プライベートモード中は連携できません。</Hint>
        ) : editing === settings ? (
          <Editor settings={settings} close={() => set(undefined)} />
        ) : (
          <ion-button
            expand="block"
            fill="outline"
            data-todoist={account ? 'disconnect' : 'setup'}
            onClick={() => set(settings)}
          >
            {account ? '連携を解除する' : '連携を設定する'}
          </ion-button>
        )}
      </ion-list>
      {account && !settings.privateMode && !controller.demo && editing !== settings && (
        <Projects key={account.generation} account={account.generation} />
      )}
    </Page>
  )
}
function Status({ generation }: { generation: string }) {
  const { store } = useEnv()
  const { value, notice } = useRecords(() => todoistCurrent(store.db, generation), undefined, true)
  return (
    <>
      {notice}
      <Hint>
        {value === undefined
          ? '連携情報を確認しています。'
          : value
            ? '連携済みです。'
            : '連携が無効です。解除してから連携し直してください。'}
      </Hint>
    </>
  )
}
function Editor({ settings, close }: { settings: Settings; close: () => void }) {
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
  const remove = !!settings.todoist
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
          この端末のトークンとプロジェクトの選択、タスクの対応付けを削除します。結果が未確認の操作は照合できなくなります。端末とTodoistのタスクは残ります。トークンはTodoistで別途失効させてください。
        </Hint>
      ) : (
        <>
          <Hint>
            個人用APIトークンは選んだプロジェクト以外のタスクも読み書き・削除できる強い権限を持ちます。接続確認で
            api.todoist.com
            からプロジェクト一覧を取得し、成功するとトークンをこの端末に保存します。失効はTodoistで行ってください。
          </Hint>
          {!busy && (
            <>
              <ion-item>
                <ion-input
                  ref={input}
                  data-todoist="token"
                  label="個人用APIトークン"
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
                      say('改行を含めずにトークンだけを貼り付けてください。')
                    }
                  }}
                  onionInput={(e: Event) => {
                    if (!active() || running.current) return
                    const value = evValue(e)
                    const ok = todoistToken.safeParse(value).success && !todoistKeyConflict(value, settings)
                    draft.current = ok ? value : ''
                    validate(ok)
                    agree(false)
                    say(!value || ok ? '' : '他の連携に使っていない半角英数字32〜128文字のトークンを入力してください。')
                  }}
                />
              </ion-item>
              <ion-item>
                <ion-checkbox
                  checked={agreed}
                  disabled={!valid}
                  data-todoist="consent"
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
        data-todoist={remove ? 'forget' : 'connect'}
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
