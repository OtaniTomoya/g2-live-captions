import { useRef, useState } from 'preact/hooks'
import type { Settings } from '../config'
import { containsStoredKey } from '../config'
import type { SessionRow } from '../db'
import { driveReceipt } from '../drive-delivery'
import { type DrivePreview, driveAction, drivePending, previewDrive, saveDrive } from '../drive-send'
import { Hint } from './common'
import { useData, useEnv } from './env'
import { useExport } from './use-export'

const status = {
  accepted: '保存しました。',
  unverified: '書き込みは受け付けられました。版や共有状態を確認できません。ドライブで共有設定を確認してください。',
  unknown: '届いたか分かりません。ドライブで文書と共有設定を確認してください。',
  pending: '前回の保存から1分以上待ち、ドライブの文書を確認してからこの画面を開き直してください。',
  conflict: '編集や共有の変更がないかドライブで確認してください。上書きしていません。',
  unavailable: '文書を確認できません。接続先や共有設定、文書の内容を確認してください。',
  cancelled: '保存を中止しました。ドライブに空の文書が残る場合があります。',
  rate: '利用上限に達しました。時間をおいて確認してください。',
  changed: '設定や会話が変わりました。もう一度確認してください。',
  access: 'ドライブの接続と書き込み権限を確認してください。',
}
const actions = {
  create: '新しい文書を作ります。バックアップの復元前に保存した文書が別に残っている場合があります。',
  update: '前回の文書の本文を置き換えます。',
  recover:
    '前回の保存で空の文書が残っていれば、その文書に書き込みます。見つからない場合や本文がある場合は保存しません。',
}
const risk = '保存中は共有設定を変更しないでください。同時に共有すると要約が他の人に見える場合があります。'
export function DriveExport({ session }: { session: SessionRow }) {
  const { settings } = useData()
  const [opened, set] = useState<Settings>()
  if (!settings.drive || settings.privateMode || !session.endedAt) return null
  const last = session.driveDocument
  const file = last?.generation === settings.drive.generation && driveReceipt.safeParse(last.receipt).data
  const href = file && 'https://docs.google.com/document/d/' + file.id + '/edit'
  return (
    <>
      {last && opened !== settings && <Hint>Google ドライブの前回の保存結果　{status[last.state]}</Hint>}
      {href && !containsStoredKey(href, settings) && (
        <ion-button fill="clear" href={href} target="_blank" rel="noopener noreferrer">
          前回の文書を開く
        </ion-button>
      )}
      {opened === settings ? (
        <Review key={session.id} id={session.id} settings={settings} close={() => set(undefined)} />
      ) : (
        <ion-button fill="outline" onClick={() => set(settings)}>
          Google ドライブへの保存内容を確認
        </ion-button>
      )}
    </>
  )
}
function Review({ id, settings, close }: { id: string; settings: Settings; close: () => void }) {
  const { store, overlays } = useEnv()
  const [data, show] = useState<DrivePreview>()
  const [message, say] = useState('要約を確認しています…')
  const [busy, wait] = useState(false)
  const sending = useRef(false)
  const { signal, active, anchor, lock } = useExport(settings, close, () => {
    void previewDrive(store.db, id, owner)
      .then((next) => {
        if (!active()) return
        show(next)
        say(next ? '' : '最新の要約と根拠の発言が必要です。記録の抜けやタブ音声、認証情報を含む場合は保存できません。')
      })
      .catch(() => {
        if (active()) say('会話を読み込めませんでした。')
      })
  })
  const owner = { signal, active, settings }
  const action = actions[driveAction(data?.previous).kind]
  const warning =
    data?.previous && data.previous.generation !== data.generation
      ? '接続が変わりました。前回と同じアカウントか確認してください。'
      : ''
  async function send() {
    if (!data || sending.current || !active()) return
    sending.current = true
    wait(true)
    try {
      if (
        !(await overlays.confirm({
          signal,
          header: 'Google ドライブに保存しますか',
          message: warning + action + risk + '端末から削除しても文書は残ります。',
          confirm: '保存する',
        })) ||
        !active()
      )
        return
      show(undefined)
      say('保存中です。中止しても届く場合があります。')
      const result = await saveDrive(store, data, owner)
      if (active()) say(status[result])
    } catch {
      if (active()) {
        show(undefined)
        say(status.unknown)
      }
    } finally {
      sending.current = false
      if (active()) wait(false)
    }
  }
  return (
    <div ref={anchor}>
      {data?.previous && <Hint>Google ドライブの前回の保存結果　{status[data.previous.state]}</Hint>}
      {message && <Hint>{message}</Hint>}
      {data && (
        <>
          <Hint>
            {warning}
            {action} 要約だけを送ります。原文、引用元、用語集は加えません。{risk}
          </Hint>
          <ion-item>
            <ion-label class="ion-text-wrap" style={{ overflowWrap: 'anywhere' }}>
              <h2>会話の要約（AIの提案）</h2>
              {data.outline.map((section) => (
                <div key={section.heading}>
                  <h3>{section.heading}</h3>
                  {section.items.map((item, index) => (
                    <p key={index}>
                      {section.checkbox ? '☐ ' : '• '}
                      {item}
                    </p>
                  ))}
                </div>
              ))}
            </ion-label>
          </ion-item>
          {drivePending(data.previous) ? (
            <Hint>{status.pending}</Hint>
          ) : (
            <ion-button disabled={busy} onClick={() => void send()}>
              ドライブへの保存を確認
            </ion-button>
          )}
        </>
      )}
      <ion-button fill="clear" onClick={lock}>
        {busy ? '中止して閉じる' : '閉じる'}
      </ion-button>
    </div>
  )
}
