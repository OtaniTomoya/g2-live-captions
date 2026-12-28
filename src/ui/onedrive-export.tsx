import { useRef, useState } from 'preact/hooks'
import { containsStoredKey, type Settings } from '../config'
import type { SessionRow } from '../db'
import { closedAttempt, type OneDrivePreview, oneDriveRecord, previewOneDrive, saveOneDrive } from '../onedrive-send'
import { Hint } from './common'
import { useData, useEnv } from './env'
import { useExport } from './use-export'

const status = {
  saved: '保存しました。会話を編集しても保存した文書は変わりません。',
  unknown: '保存結果を確認できません。OneDriveでファイル名と共有設定を確認してください。重複を防ぐため再送しません。',
  cancelled: '送信を中止しました。',
  access: 'OneDriveの許可を確認してください。失効した場合は設定から連携し直してください。',
  rate: '利用上限に達しました。時間をおいてからお試しください。',
  unsafe: '文書か保存先を確認できません。自分だけが使うアプリ専用フォルダーが必要です。',
  unavailable:
    '通信環境とOneDriveの設定を確認して再試行してください。許可が失効した場合は設定から連携し直してください。',
  changed: '設定や会話が変わりました。閉じてもう一度確認してください。',
}
const risk =
  '自分だけが使うアプリ専用フォルダーに保存してください。共有を検出できない場合や、保存中に共有すると他の人にも見える場合があります。'
export function oneDriveDeletion(session: SessionRow, settings: Settings) {
  if (!session.oneDriveDocument) return ''
  const last = oneDriveRecord.safeParse(session.oneDriveDocument)
  if (!last.success || !closedAttempt(last.data)) return ''
  const file = 'G2-' + last.data.marker + '.docx'
  return (
    (last.data.state === 'saved' ? 'OneDriveの文書は残ります。' : 'OneDriveに文書が残っている可能性があります。') +
    (file && !containsStoredKey(file, settings) ? '削除前にファイル名を控えてください（' + file + '）。' : '')
  )
}
export function OneDriveExport({ session }: { session: SessionRow }) {
  const { settings } = useData()
  const [opened, set] = useState<Settings>()
  if (!settings.onedrive || settings.privateMode || !session.endedAt) return null
  const last = oneDriveRecord.optional().safeParse(session.oneDriveDocument)
  if (!last.success) return <Hint>OneDriveの保存記録を確認できません。</Hint>
  const file = last.data && closedAttempt(last.data) && 'G2-' + last.data.marker + '.docx'
  return (
    <>
      {opened === settings ? (
        <Review key={session.id} id={session.id} settings={settings} close={() => set(undefined)} />
      ) : (
        <>
          {last.data && (
            <Hint>
              OneDriveの前回の保存結果　{status[last.data.state]}
              {last.data.generation !== settings.onedrive.generation && '前回の連携先で確認してください。'}
            </Hint>
          )}
          {!closedAttempt(last.data) && (
            <ion-button fill="outline" onClick={() => set(settings)}>
              OneDriveへの保存内容を確認
            </ion-button>
          )}
        </>
      )}
      {file && !containsStoredKey(file, settings) && (
        <Hint>
          <span style={{ overflowWrap: 'anywhere' }}>OneDriveのファイル名　{file}</span>
        </Hint>
      )}
    </>
  )
}
function Review({ id, settings, close }: { id: string; settings: Settings; close: () => void }) {
  const { store, overlays } = useEnv()
  const [data, show] = useState<OneDrivePreview>()
  const [message, say] = useState('要約を確認しています…')
  const [busy, wait] = useState(false)
  const sending = useRef(false)
  const owner = useExport(settings, close, () => {
    void previewOneDrive(store.db, id, { ...owner, settings })
      .then((next) => {
        if (!owner.active()) return
        if (!next)
          return say('最新の要約と根拠の発言が必要です。記録の抜けやタブ音声、認証情報を含む場合は保存できません。')
        if (next.previous && closedAttempt(next.previous)) return say(status[next.previous.state])
        show(next)
        say('')
      })
      .catch(() => {
        if (owner.active()) say('会話を読み込めませんでした。')
      })
  })
  async function send() {
    if (!data || sending.current || !owner.active()) return
    sending.current = true
    wait(true)
    try {
      if (
        !(await overlays.confirm({
          signal: owner.signal,
          header: 'OneDriveにWord文書を保存しますか',
          message: risk + '端末から会話を削除しても文書は残ります。',
          confirm: '保存する',
        })) ||
        !owner.active()
      )
        return
      show(undefined)
      say('保存中です。中止しても届く場合があります。')
      const result = await saveOneDrive(store, data, { ...owner, settings })
      if (owner.active()) say(status[result])
    } catch {
      if (owner.active()) {
        show(undefined)
        say(status.unknown)
      }
    } finally {
      sending.current = false
      if (owner.active()) wait(false)
    }
  }
  return (
    <div ref={owner.anchor}>
      {message && <Hint>{message}</Hint>}
      {data && (
        <>
          <Hint>
            OneDriveに要約だけを送ります。会話ごとに一度だけ作成し、上書きしません。バックアップから復元した会話は重複することがあります。
            {risk}
          </Hint>
          <ion-item>
            <ion-label class="ion-text-wrap" style={{ overflowWrap: 'anywhere' }}>
              <h2>{data.report.title}</h2>
              {data.report.notes.map((note) => (
                <p key={note}>{note}</p>
              ))}
              {data.report.sections.map((section) => (
                <div key={section.id}>
                  <h3>{section.label}</h3>
                  {section.lines.map((line, i) => (
                    <p key={i}>{line}</p>
                  ))}
                </div>
              ))}
            </ion-label>
          </ion-item>
          <ion-button disabled={busy} onClick={() => void send()}>
            OneDriveへの保存を確認
          </ion-button>
        </>
      )}
      <ion-button fill="clear" onClick={owner.lock}>
        {busy ? '中止して閉じる' : '閉じる'}
      </ion-button>
    </div>
  )
}
