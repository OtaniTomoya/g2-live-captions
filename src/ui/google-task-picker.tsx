import { useState } from 'preact/hooks'
import { googleTaskAccountCurrent } from '../google-task-account'
import { reviewChoice } from '../task-choice'
import { Hint } from './common'
import { useEnv } from './env'
import { TaskChanges } from './google-task-changes'
import { TaskInbox } from './google-task-inbox'
import { TaskOutbox } from './google-task-outbox'
import { useRecords } from './people'
import { Picker } from './task-picker'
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
