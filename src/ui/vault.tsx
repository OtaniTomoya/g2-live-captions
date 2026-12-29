import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import type { Settings } from '../config'
import type { SessionRow } from '../db'
import {
  previewVault,
  removeVault,
  saveVault,
  syncVault,
  type VaultNote,
  type VaultPreview,
  vaultExcerpt,
  vaultMarkdown,
  vaultRows,
  vaultZip,
} from '../vault'
import { Hint, Page } from './common'
import { useData, useEnv } from './env'
import { currentExport, publishExport, useExportRecovery } from './export-job'
import { fmtDateTime } from './format'
import { useRecords } from './people'
import { useExport } from './use-export'

const keep = '会話を削除しても保存期間を過ぎても、保管庫のノートは残ります。'
const messages = {
  duplicate: 'この会話のノートはすでにあります。設定の「Obsidian 保管庫」で確認してください。',
  changed: '会話が変わりました。内容を確認し直してください。',
  full: '保管庫は100件までです。不要なノートを削除してください。',
  invalid: 'この内容は保存できません。文字や認証情報を確認してください。',
  saved: '端末内に保存しました。設定の「Obsidian 保管庫」で確認できます。',
}
export function VaultExport({ session }: { session: SessionRow }) {
  const { settings } = useData()
  const [opened, set] = useState<Settings>()
  if (settings.privateMode || session.imported || session.endedAt === null || session.mergeId) return null
  const folder = session.folderOutcome
  const result = session.vaultOutcome
  return (
    <>
      {session.obsOutcome && (
        <Hint>
          Obsidianへの自動送信　
          {
            {
              verified: '保存して内容を確認しました。',
              skipped: '送信を見送りました。',
              failed: '送信できませんでした。接続と許可を確認してください。',
              paused:
                'アクセス拒否、同名ファイル、または安全を確認できないため、この接続の自動送信を停止しました。保存先を確認してから接続し直してください。',
              pauseFailed: '自動送信の停止を確認できません。次の会話の前にObsidianの接続を解除してください。',
              unconfirmed: '結果を確認できていません。保管庫で内容を照合してください。',
            }[session.obsOutcome]
          }
        </Hint>
      )}
      {session.davOutcome && (
        <Hint>
          WebDAVへの自動送信　
          {
            {
              verified: '保存して内容を確認しました。',
              skipped: '送信を見送りました。',
              failed: '送信できませんでした。接続と許可を確認してください。',
              paused:
                'アクセス拒否、同名ファイル、または安全を確認できないため、この接続の自動送信を停止しました。保存先を確認してから接続し直してください。',
              pauseFailed: '自動送信の停止を確認できません。次の会話の前にWebDAVの接続を解除してください。',
              unconfirmed: '結果を確認できていません。保管庫で内容を照合してください。',
            }[session.davOutcome]
          }
        </Hint>
      )}
      {session.githubOutcome && (
        <Hint>
          GitHubへの自動送信　
          {
            {
              created: '保存しました。端末で削除してもGitHubの履歴は残ります。',
              skipped: '送信を見送りました。',
              failed: '送信できませんでした。接続と許可を確認してください。',
              access:
                'アクセスが拒否されたため、このモードの自動送信を解除しました。トークンと権限を確認してください。',
              unsafe:
                '保存先や本文の安全を確認できず、このモードの自動送信を解除しました。非公開設定や共有状況、本文を確認してください。',
              revokeFailed:
                '自動送信の解除を確認できません。次の会話の前に保管庫で許可を確認し、必要ならGitHubの接続を解除してください。',
              unconfirmed: '結果を確認できていません。保管庫とGitHubで確認してください。',
            }[session.githubOutcome]
          }
        </Hint>
      )}
      {result && (
        <Hint>
          {'終了時の自動保存　'}
          {result === 'saved'
            ? '保存しました。'
            : result === 'duplicate'
              ? '保存済みでした。'
              : result === 'full'
                ? messages.full
                : result === 'unconfirmed'
                  ? '結果を確認できていません。保管庫で確認してください。'
                  : session.saveIncomplete
                    ? '保存を見送りました。会話に欠落があります。'
                    : '保存を見送りました。手動で保存できるか内容を確認してください。'}
        </Hint>
      )}
      {folder && (
        <Hint>
          {'フォルダへの自動コピー　'}
          {
            {
              verified: '保存した内容を確認しました。会話を消してもコピーは残ります。',
              permission:
                '権限がありません。設定の「Obsidian 保管庫」で保存先を選び直してください。手動コピーは全モードと取り込んだノートが対象です。1件だけ移す場合はZIPから取り出してください。',
              skipped: 'コピーを見送りました。保管庫とモードの設定を確認してください。',
              conflict: '同名のファイルがあるためコピーしませんでした。',
              unconfirmed:
                '結果は未確認です。手動でコピーする前に、保存先に空のファイルやコピーが残っていないか確認してください。',
            }[folder]
          }
        </Hint>
      )}
      {session.saveIncomplete ? null : opened === settings ? (
        <Review key={session.id} id={session.id} settings={settings} close={() => set(undefined)} />
      ) : (
        <ion-button fill="outline" onClick={() => set(settings)}>
          Obsidian 用のノートを確認
        </ion-button>
      )}
    </>
  )
}
type Screen = { settings: Settings; close: () => void }
function Review({ id, settings, close }: Screen & { id: string }) {
  const { store, overlays } = useEnv()
  const [data, show] = useState<VaultPreview>()
  const [message, say] = useState('発言を確認しています…')
  const [busy, wait] = useState(false)
  const sending = useRef(false)
  const view = useExport(settings, close, () => {
    void previewVault(store.db, id, owner)
      .then((next) => {
        if (!view.active()) return
        if (next === 'duplicate') return say(messages.duplicate)
        if (!next)
          return say('保存するモードのマイク発言が必要です。認証情報を含む場合や長すぎる会話は保存できません。')
        say('')
        show(next)
      })
      .catch(() => {
        if (view.active()) say('会話を読み込めませんでした。')
      })
  })
  const owner = { settings, active: view.active }
  async function save() {
    if (!data || sending.current || !view.active()) return
    sending.current = true
    wait(true)
    try {
      if (
        !(await overlays.confirm({
          signal: view.signal,
          header: '端末内にノートを保存しますか',
          message: keep,
          confirm: '保存する',
        })) ||
        !view.active()
      )
        return
      show(undefined)
      say('保存しています…')
      const result = await saveVault(store.db, data, owner)
      if (view.active()) say(messages[result])
    } catch {
      if (view.active()) say('保存できませんでした。端末の空き容量を確認してください。')
    } finally {
      sending.current = false
      if (view.active()) wait(false)
    }
  }
  return (
    <div ref={view.anchor}>
      {message && <Hint>{message}</Hint>}
      {data && (
        <>
          <Hint>マイクの発言だけを端末内に保存します。{keep}</Hint>
          <Hint>
            {fmtDateTime(data.created)}
            {data.incomplete && '　一部の音声が抜けています。'}
          </Hint>
          <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{data.speech}</div>
          <ion-button disabled={busy} onClick={() => void save()}>
            保管庫に保存
          </ion-button>
        </>
      )}
      <ion-button fill="clear" onClick={view.lock}>
        閉じる
      </ion-button>
    </div>
  )
}
type Sharing = { report: (failed: boolean) => void }

import { obsidianOrigin, webdavOrigin } from '../providers'
import { FolderPanel } from './folder-panel'
import { GithubReceipt, GithubSend, WebdavReceipt } from './github-send'
import { GithubSettings } from './github-settings'
import { MarkdownPanel } from './markdown-panel'
import { WebdavSettings } from './webdav-settings'
export function VaultPage() {
  const [message, say] = useState('')
  const [importing, select] = useState<Settings>()
  const [failed, report] = useState(false)
  const { recovery } = useExportRecovery()
  const { settings } = useData()
  const [opened, set] = useState<Settings>()
  return (
    <Page title="Obsidian 保管庫" back={true}>
      <Hint>
        このアプリ内のノートです。ZIPを展開し、MarkdownファイルをObsidianの保管庫に移してください。自動コピーはモードごとに許可した場合だけ行います。
      </Hint>
      <Hint>
        {keep}同期した資料は保管庫と別に残ります。どちらもバックアップには含まれません。端末の全データ削除で消えます。
      </Hint>
      {recovery}
      {opened !== settings && importing !== settings && (
        <>
          <WebdavSettings settings={settings} />
          <WebdavSettings service="obsidian" settings={settings} />
        </>
      )}
      {opened !== settings && importing !== settings && <GithubSettings settings={settings} />}
      {failed && <Hint>ZIPを共有できませんでした。共有先を確認してください。</Hint>}
      {message && <Hint>{message}</Hint>}
      {settings.privateMode ? (
        <Hint>プライベート中は保管庫を開けません。</Hint>
      ) : importing === settings ? (
        <MarkdownPanel settings={settings} close={() => select(undefined)} />
      ) : opened === settings ? (
        <Entries report={report} settings={settings} close={() => set(undefined)} />
      ) : (
        <>
          <ion-button onClick={() => set(settings)}>保管庫を開く</ion-button>
          <ion-button fill="outline" onClick={() => select(settings)}>
            Markdownを取り込む
          </ion-button>
          <FolderPanel settings={settings} say={say} />
        </>
      )}
    </Page>
  )
}
function Entries({ settings, close, report }: Screen & Sharing) {
  const [removed, mark] = useState<string>()
  const { store, overlays } = useEnv()
  const [sending, send] = useState<{ id: string; service: 'webdav' | 'obsidian' | 'github' }>()
  const [chosen, choose] = useState<string>()
  const [busy, wait] = useState(false)
  const { anchor, active, signal, lock } = useExport(settings, close, () => {})
  const owner = { settings, active }
  const { value, notice } = useRecords(() => vaultRows(store.db, owner), undefined, true)
  const visibleIds = useMemo(
    () => new Set(value?.filter((row) => vaultMarkdown(row, settings)).map((row) => row.id)),
    [value, settings],
  )
  const subject = value?.find((v) => v.id === sending?.id)
  if (sending)
    return (
      <div ref={anchor}>
        {notice}
        {subject ? (
          <GithubSend
            service={sending.service}
            row={subject}
            settings={settings}
            active={active}
            signal={signal}
            close={() => send(undefined)}
          />
        ) : (
          <>
            <Hint>ノートを確認できません。</Hint>
            <ion-button onClick={() => send(undefined)}>一覧に戻る</ion-button>
          </>
        )}
      </div>
    )
  async function sync(rows: VaultNote[]) {
    if (busy || !active()) return
    wait(true)
    try {
      if (
        !(await overlays.confirm({
          signal,
          header: '保管庫を資料に同期しますか',
          message:
            rows.length +
            '件を確認し、未登録のノートを資料に追加します。資料から削除したものも再度追加します。保管庫から削除しても資料は残ります。同期時は送信しません。後で資料に質問したりモードに連携したりすると、本文がAIに送られることがあります。',
          confirm: '同期する',
        })) ||
        !active()
      )
        return
      const result = await syncVault(store.db, rows, owner)
      if (active()) overlays.toast('資料に' + result.added + '件追加しました。登録済みは' + result.skipped + '件です。')
    } catch {
      if (active()) overlays.toast('同期できませんでした。保管庫の内容と端末の空き容量を確認してください。', 'danger')
    } finally {
      if (active()) wait(false)
    }
  }
  async function remove(row: VaultNote) {
    if (busy || !active()) return
    wait(true)
    try {
      if (
        !(await overlays.confirm({
          signal,
          header: 'ノートを削除しますか',
          message:
            '端末内のノートを削除します。会話、資料、書き出したファイルは残ります。資料に質問すると本文がAIに送られることがあります。',
          confirm: '削除',
          destructive: true,
        })) ||
        !active()
      )
        return
      await removeVault(store.db, row.id, owner)
      if (active()) mark(row.id)
      if (active()) choose(undefined)
    } catch {
      if (active()) overlays.toast('ノートを削除できませんでした。', 'danger')
    } finally {
      if (active()) wait(false)
    }
  }
  return (
    <div ref={anchor}>
      {notice}
      {value && (
        <>
          <Hint>{value.length}件 / 100件</Hint>
          {value.length ? (
            !busy &&
            !value.some((row) => row.id === removed) && (
              <>
                <ion-button fill="outline" onClick={() => void sync(value)}>
                  今すぐ資料に同期
                </ion-button>
                <Archive report={report} rows={value} settings={settings} active={active} />
              </>
            )
          ) : (
            <Hint>会話の書き出し画面でノートを保存できます。</Hint>
          )}
          <ion-list inset={true}>
            {value.map((row) => {
              const visible = visibleIds.has(row.id)
              return (
                <div key={row.id}>
                  <ion-item button={true} detail={false} onClick={() => choose(row.id === chosen ? undefined : row.id)}>
                    <ion-label class="ion-text-wrap">
                      {row.source === 'markdown' && '取込 ' + row.position + '　'}
                      {fmtDateTime(row.created)}
                      {row.incomplete && '　一部の音声が抜けています。'}
                      <p style={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>
                        {visible ? vaultExcerpt(row.speech, 40) : '認証情報や表示できない文字を含むため非表示です。'}
                      </p>
                    </ion-label>
                  </ion-item>
                  {chosen === row.id && (
                    <>
                      {visible && (
                        <div class="hint" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                          {row.speech}
                        </div>
                      )}
                      <WebdavReceipt row={row} service="obsidian" settings={settings} />
                      {visible &&
                        !row.source &&
                        settings.obsidian &&
                        settings.obsidian.origin === obsidianOrigin() &&
                        !busy && (
                          <ion-button fill="outline" onClick={() => send({ id: row.id, service: 'obsidian' })}>
                            Obsidianへの送信内容を確認
                          </ion-button>
                        )}
                      <WebdavReceipt row={row} settings={settings} />
                      {visible &&
                        !row.source &&
                        settings.webdav &&
                        settings.webdav.origin === webdavOrigin() &&
                        !busy && (
                          <ion-button fill="outline" onClick={() => send({ id: row.id, service: 'webdav' })}>
                            WebDAVへの送信内容を確認
                          </ion-button>
                        )}
                      <GithubReceipt row={row} settings={settings} />
                      {visible && !row.source && settings.github && !busy && (
                        <ion-button fill="outline" onClick={() => send({ id: row.id, service: 'github' })}>
                          GitHubへの送信内容を確認
                        </ion-button>
                      )}
                      <ion-button disabled={busy} color="danger" fill="clear" onClick={() => void remove(row)}>
                        ノートを削除
                      </ion-button>
                    </>
                  )}
                </div>
              )
            })}
          </ion-list>
        </>
      )}
      <ion-button fill="clear" onClick={lock}>
        保管庫を閉じる
      </ion-button>
    </div>
  )
}
function Archive({
  rows,
  settings,
  active,
  report,
}: Sharing & { rows: VaultNote[]; settings: Settings; active: () => boolean }) {
  const { controller, overlays } = useEnv()
  const [ready, set] = useState<{ rows: VaultNote[]; file: File; share: boolean; url: string }>()
  const { exporting } = useExportRecovery()
  const url = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    set(undefined)
    return () => {
      if (url.current) URL.revokeObjectURL(url.current)
      url.current = undefined
    }
  }, [rows])
  function prepare() {
    if (!active() || currentExport() || url.current) return
    try {
      const bytes = vaultZip(rows, settings)
      const file = new File([new Uint8Array(bytes)], 'G2-notes.zip', { type: 'application/zip' })
      let share = false
      try {
        share = !!navigator.share && navigator.canShare?.({ files: [file] }) === true
      } catch {}
      url.current = URL.createObjectURL(file)
      set({ rows, file, share, url: url.current })
    } catch {
      overlays.toast('ZIPを作成できません。認証情報を含むノートや端末の空き容量を確認してください。', 'danger')
    }
  }
  function approve() {
    if (!active() || currentExport() || ready?.rows !== rows || ready.url !== url.current) return false
    const release = controller.holdStarts?.('handoff')
    if (!release) {
      overlays.toast('会話や音声の処理を終了してから保存してください。')
      return false
    }
    release()
    return true
  }
  async function share() {
    if (!ready || !approve()) return
    const token = Symbol()
    report(false)
    publishExport({ token, phase: 'share' })
    try {
      await navigator.share({ files: [ready.file] })
    } catch (e) {
      if (currentExport()?.token === token && !(e instanceof Error && e.name === 'AbortError')) report(true)
    } finally {
      if (currentExport()?.token === token) publishExport(null)
    }
  }
  return (
    <>
      <Hint>ZIPにはすべてのノートが暗号化せずに入ります。保存先と共有先を確認してください。</Hint>
      {ready?.rows === rows ? (
        <>
          <ion-button
            disabled={exporting}
            href={ready.url}
            download={ready.file.name}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e: Event) => {
              if (!approve()) e.preventDefault()
            }}
          >
            ZIPを保存
          </ion-button>
          {ready.share && (
            <ion-button disabled={exporting} onClick={() => void share()}>
              ZIPを共有
            </ion-button>
          )}
        </>
      ) : (
        <ion-button disabled={exporting} onClick={prepare}>
          ZIPを作成
        </ion-button>
      )}
    </>
  )
}
