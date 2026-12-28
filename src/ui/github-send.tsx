import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { containsStoredKey, type Settings } from '../config'
import { submitGithub } from '../github-submit'
import { type VaultNote, vaultFilename, vaultMarkdown } from '../vault'
import { evChecked, Hint } from './common'
import { useEnv } from './env'
import { Target } from './github-settings'

const results = {
  pending: '送信中、または結果が未確認です。1分以上待ってGitHubでファイルを確認してください。',
  created: 'GitHubに新しいファイルを保存しました。',
  cancelled: 'ファイルを送信する前に中止しました。',
  access: 'アクセスできません。トークンと権限を確認してください。',
  rate: 'GitHubの利用制限です。時間をおいてください。',
  conflict: '競合または書き込み拒否です。上書きしていません。GitHubで確認してください。',
  unknown: '送信結果が未確認です。再操作の前にGitHubでファイルを確認してください。',
  unavailable: '接続できません。通信環境を確認してください。',
  unsafe: '送信できません。接続先と本文を確認してください。',
  storage: '端末で送信準備ができません。空き容量を確認してください。',
  waiting: '前の送信結果が未確認です。1分待ってGitHubでファイルを確認し、必要なら一覧から開き直してください。',
  changed: '送信中か、ノートの状態が変わりました。保管庫を開き直してください。',
}
export function GithubReceipt({
  row,
  settings,
  preview = false,
}: {
  row: VaultNote
  settings: Settings
  preview?: boolean
}) {
  if (!row.github || row.source) return null
  const path = vaultFilename(row)
  return (
    <Hint>
      {row.github.revision === settings.github?.revision ? 'GitHub　' : '以前のGitHub接続　'}{' '}
      {results[row.github.status]}
      {!preview && !containsStoredKey(path, settings) && (
        <span style={{ display: 'block', overflowWrap: 'anywhere' }}>{path}</span>
      )}
    </Hint>
  )
}
export function GithubSend({
  row,
  settings,
  active,
  signal,
  close,
}: {
  row: VaultNote
  settings: Settings
  active: () => boolean
  signal: AbortSignal
  close: () => void
}) {
  const { store } = useEnv()
  const [initial] = useState(row)
  const [life] = useState(() => new AbortController())
  const [agreed, agree] = useState(false)
  const [busy, wait] = useState(false)
  const [notice, say] = useState('')
  const running = useRef(false)
  const saved = settings.github
  const markdown = vaultMarkdown(initial, settings)
  const current = () => active() && !signal.aborted && !life.signal.aborted
  useLayoutEffect(() => () => life.abort(), [life])
  const changed =
    !saved ||
    !markdown ||
    initial.source ||
    row.id !== initial.id ||
    row.source ||
    row.sessionId !== initial.sessionId ||
    vaultMarkdown(row, settings) !== markdown
  useLayoutEffect(() => {
    if (changed) life.abort()
  }, [changed, life])
  if (changed || life.signal.aborted)
    return (
      <>
        <Hint>ノートが変わりました。</Hint>
        <ion-button onClick={close}>一覧に戻る</ion-button>
      </>
    )
  async function send() {
    if (!saved || !markdown || !current() || running.current || !agreed) return
    running.current = true
    wait(true)
    const result = await submitGithub(store.db, {
      settings,
      note: initial,
      markdown,
      revision: saved.revision,
      active: current,
      signal: AbortSignal.any([signal, life.signal]),
    })
    if (current()) {
      say(results[result])
      wait(false)
    }
  }
  return (
    <>
      <Target settings={settings} value={saved.destination} />
      <Hint>
        <span style={{ overflowWrap: 'anywhere' }}>{vaultFilename(initial)}</span>
      </Hint>
      {!busy && !notice && <GithubReceipt row={initial} settings={settings} preview />}
      <div class="hint" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
        {markdown}
      </div>
      <Hint>
        この全文を平文で送ります。削除しても履歴に残り、送信中や後の共有・公開で他の人に読まれるおそれがあります。上書きや自動再送はしません。送信後に画面を閉じても取り消せません。
      </Hint>
      {notice ? (
        <Hint>{notice}</Hint>
      ) : busy ? (
        <Hint>送信を確認中です。</Hint>
      ) : (
        <>
          <ion-item>
            <ion-checkbox data-github="send" checked={agreed} onionChange={(e: Event) => agree(evChecked(e))}>
              <span style={{ display: 'block', whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
                本人専用の非公開先で、共有、招待、外部連携がなく、Actionsが無効なことを確認しました
              </span>
            </ion-checkbox>
          </ion-item>
          <ion-button disabled={!agreed} onClick={() => void send()}>
            この1件をGitHubに送る
          </ion-button>
        </>
      )}
      <ion-button
        fill="clear"
        onClick={() => {
          life.abort()
          close()
        }}
      >
        {busy ? '中断して一覧に戻る' : '一覧に戻る'}
      </ion-button>
    </>
  )
}
