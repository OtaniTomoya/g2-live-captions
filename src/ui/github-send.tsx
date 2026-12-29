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

import { containsCredential } from '../config'
import { submitWebdav } from '../webdav-submit'

type Remote = 'webdav' | 'obsidian'
const davResults = {
  unchecked: '保存先を確認できませんでした。前の送信記録は変更していません。',
  missingFile: '保存先にファイルが見つかりません。再送はしていません。',
  different: '保存先の内容が異なります。上書きはしていません。',
  pending: '結果未確認です。1分以上待ってから保存先の内容を確認してください。',
  matched: '保存先の内容が一致しました。作成者は確認できません。',
  verified: 'WebDAVに保存し、内容の一致を確認しました。',
  unknown: '送信結果を確認できません。再送する前に保存先の内容を確認してください。',
  access: 'WebDAVの専用パスワードと権限を確認してください。',
  missing: '保存先フォルダを確認してください。',
  full: '保存先の空き容量を確認してください。',
  failed: '通信と保存先を確認してください。',
  unsafe: '送信先または本文を確認してください。',
  conflict: '同名のファイルがあります。保存先を確認してください。',
  cancelled: results.cancelled,
  changed: results.changed,
  waiting: '前の操作が未確認です。1分以上待って一覧から開き直してください。',
  storage: results.storage,
}
const obsResults = {
  ...davResults,
  verified: 'Obsidianに保存し、内容の一致を確認しました。',
  access: 'Obsidianの専用トークンと権限を確認してください。',
}
export function WebdavReceipt({
  row,
  settings,
  service = 'webdav',
}: {
  row: VaultNote
  settings: Settings
  service?: Remote
}) {
  const receipt = row[service]
  const label = service === 'webdav' ? 'WebDAV' : 'Obsidian'
  if (!receipt || row.source) return null
  const name = vaultFilename(row)
  return (
    <Hint>
      {receipt.revision === settings[service]?.revision ? label + '　' : '以前の' + label + '接続　'}
      {(service === 'webdav' ? davResults : obsResults)[receipt.status]}
      {!containsStoredKey(name, settings) && <span style={{ display: 'block', overflowWrap: 'anywhere' }}>{name}</span>}
    </Hint>
  )
}
export function GithubSend({
  service,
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
  service: Remote | 'github'
  close: () => void
}) {
  const { store } = useEnv()
  const [initial] = useState(row)
  const [life] = useState(() => new AbortController())
  const [agreed, agree] = useState(false)
  const [busy, wait] = useState(false)
  const [notice, say] = useState('')
  const running = useRef(false)
  const saved = settings[service]
  const dav = service !== 'github'
  const obs = service === 'obsidian'
  const target = dav ? settings[service] : null
  const markdown = vaultMarkdown(initial, settings)
  const current = () => active() && !signal.aborted && !life.signal.aborted
  useLayoutEffect(() => () => life.abort(), [life])
  const changed =
    !saved ||
    (dav && (!target || containsCredential(target.origin, settings))) ||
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
  async function send(readOnly = false) {
    if (!saved || !markdown || !current() || running.current || !agreed) return
    running.current = true
    wait(true)
    const request = {
      settings,
      note: initial,
      markdown,
      revision: saved.revision,
      active: current,
      signal: AbortSignal.any([signal, life.signal]),
    }
    const message = dav
      ? (obs ? obsResults : davResults)[
          await submitWebdav(
            store.db,
            {
              ...request,
              readOnly,
              verify: async () => !!(await store.verifyWebdav(settings, service)),
            },
            service,
          )
        ]
      : results[await submitGithub(store.db, request)]
    if (current()) {
      say(message)
      wait(false)
    }
  }
  return (
    <>
      {dav ? (
        <Hint>
          <bdi style={{ overflowWrap: 'anywhere' }}>
            {target?.origin}
            {obs ? '/vault/G2/' : '/vault/'}
          </bdi>
          {obs ? '　Obsidian' : '　ユーザー名 g2'}
        </Hint>
      ) : (
        settings.github && <Target settings={settings} value={settings.github.destination} />
      )}
      <Hint>
        <span style={{ overflowWrap: 'anywhere' }}>{vaultFilename(initial)}</span>
      </Hint>
      {!busy &&
        !notice &&
        (dav ? (
          <WebdavReceipt service={service} row={initial} settings={settings} />
        ) : (
          <GithubReceipt row={initial} settings={settings} preview />
        ))}
      <div class="hint" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
        {markdown}
      </div>
      <Hint>
        この全文を平文で送ります。{dav ? '保存先にコピーが残り、' : '削除しても履歴に残り、'}
        送信中や後の共有・公開で他の人に読まれるおそれがあります。上書きや自動再送はしません。送信後に画面を閉じても取り消せません。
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
                {dav
                  ? '本人専用で共有がなく、上書き防止が有効なことを確認しました'
                  : '本人専用の非公開先で、共有、招待、外部連携がなく、Actionsが無効なことを確認しました'}
              </span>
            </ion-checkbox>
          </ion-item>
          <ion-button disabled={!agreed} onClick={() => void send()}>
            この1件を{obs ? 'Obsidian' : dav ? 'WebDAV' : 'GitHub'}に送る
          </ion-button>
          {dav && initial[service]?.revision === saved?.revision && (
            <ion-button disabled={!agreed} fill="outline" onClick={() => void send(true)}>
              送信せずに保存先と照合
            </ion-button>
          )}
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
