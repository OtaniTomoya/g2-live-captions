import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { containsCredential, type Settings } from '../config'
import { obsidianOrigin, webdavOrigin } from '../providers'
import { obsidian, webdav } from '../webdav'
import { evChecked, evValue, Hint } from './common'
import { useEnv } from './env'
import { GithubAuto } from './github-auto'
import { useExport } from './use-export'

export function WebdavSettings({
  settings,
  service = 'webdav',
}: {
  settings: Settings
  service?: 'obsidian' | 'webdav'
}) {
  const { controller } = useEnv()
  const [editing, edit] = useState<Settings>()
  const [last, remember] = useState<string>()
  const dav = service === 'webdav'
  const label = dav ? 'WebDAV' : 'Obsidian専用'
  const record = settings[service]
  const origin = dav ? webdavOrigin() : obsidianOrigin()
  if (controller.demo || (!record && (!origin || settings.privateMode))) return null
  const masked = origin && containsCredential(origin, settings)
  const warning = (
    <Hint>
      {label}
      の接続先が秘密情報に似ているため、表示と接続を停止しました。鍵を含まない短いホスト名でビルドし直してください。
    </Hint>
  )
  if (!record && masked) return warning
  return (
    <ion-list inset={true}>
      {masked && !settings.privateMode && warning}
      <ion-list-header>{dav ? 'WebDAVへの接続' : 'Obsidian Local REST API への接続'}</ion-list-header>
      <Hint>
        {record
          ? record.origin === origin
            ? '接続設定を保存済みです。'
            : '接続先が変わりました。以前の設定を解除してください。'
          : '未設定です。'}
        接続だけではノートを送りません。
      </Hint>
      {origin &&
        !settings.privateMode &&
        !containsCredential(origin, settings) &&
        (!record || origin === record.origin) && (
          <Hint>
            <bdi style={{ overflowWrap: 'anywhere' }}>
              {origin}
              {dav ? '/vault/' : '/vault/G2/'}
            </bdi>
            {dav && '　ユーザー名 g2'}
          </Hint>
        )}
      {last && !settings.privateMode && (
        <Hint>
          <bdi style={{ overflowWrap: 'anywhere' }}>直近の確認用ファイル　check-{last}.md</bdi>
          　自分の試験で作成したことを確かめてから手動で削除してください。
        </Hint>
      )}
      {editing === settings ? (
        <Editor service={service} remember={remember} settings={settings} close={() => edit(undefined)} />
      ) : (
        <ion-button fill="outline" onClick={() => edit(settings)}>
          {label + (record ? 'の接続を解除する' : 'の接続設定')}
        </ion-button>
      )}
      {editing !== settings &&
        record &&
        origin === record.origin &&
        !settings.privateMode &&
        !containsCredential(origin, settings) && <GithubAuto destination={service} settings={settings} />}
    </ion-list>
  )
}

function Editor({
  service,
  settings,
  close,
  remember,
}: {
  service: 'webdav' | 'obsidian'
  settings: Settings
  close: () => void
  remember: (id: string | undefined) => void
}) {
  const dav = service === 'webdav'
  const keyLabel = dav ? '専用パスワード' : '専用トークン'
  const allowedOrigin = dav ? webdavOrigin : obsidianOrigin
  const { store } = useEnv()
  const { anchor, signal, active, lock } = useExport(settings, close, () => {})
  const draft = useRef('')
  const running = useRef(false)
  const [busy, set] = useState(false)
  const [writing, commit] = useState(false)
  const [id, renew] = useState(() => crypto.randomUUID())
  const [checked, check] = useState(false)
  const [message, report] = useState('')
  const origin = dav ? webdavOrigin() : obsidianOrigin()
  const remove = !!settings[service]
  useLayoutEffect(
    () => () => {
      draft.current = ''
    },
    [],
  )
  async function perform() {
    if (!active() || running.current || (!remove && (!checked || !origin || settings.privateMode))) return
    running.current = true
    set(true)
    report('')
    const password = draft.current
    try {
      if (!remove) {
        if (!origin || origin !== allowedOrigin() || containsCredential(origin, settings)) return
        remember(id)
        const result = await (dav ? webdav : obsidian)({
          kind: 'probe',
          current: () => store.vaultSettingsCurrent(settings),
          id,
          approved: checked,
          origin,
          password,
          settings,
          active,
          signal,
        })
        if (!active()) return
        if (result !== 'verified') {
          const reason = {
            missingFile: 'ファイルがありません。',
            different: '内容が異なります。',
            unsafe: keyLabel + 'と上書き防止の設定を確認してください。',
            access: (dav ? 'ユーザー名、' : '') + keyLabel + 'と権限を確認してください。',
            missing: '保存先フォルダを先に作成してください。',
            full: '保存先の空き容量を確認してください。',
            conflict: '同名のファイルがあります。',
            cancelled: '接続確認を中止しました。',
            failed: '通信と接続設定を確認してください。',
            unknown: '書き込み結果を確認できません。通信と保存先を確認してください。',
          }[result]
          if (result === 'conflict' || result === 'access' || result === 'missing' || result === 'full')
            remember(undefined)
          report(
            result === 'conflict' ? '同名のファイルがあります。既存のファイルを削除せず、再確認してください。' : reason,
          )
          return
        }
      }
      commit(true)
      await store.updateVaultConnection(settings, active, (current) => {
        if (!active() || current !== settings || (!remove && (!origin || origin !== allowedOrigin()))) throw Error()
        return {
          ...current,
          [service]: remove || !origin ? null : { origin, apiKey: password, revision: crypto.randomUUID() },
        }
      })
      lock()
    } catch {
      if (active())
        report(
          '接続設定を更新できませんでした。' +
            (remove ? '' : '確認用ファイルが残っていないか確認してください。check-' + id + '.md'),
        )
    } finally {
      draft.current = ''
      running.current = false
      if (active()) {
        renew(crypto.randomUUID())
        check(false)
        set(false)
        commit(false)
      }
    }
  }
  return (
    <div ref={anchor}>
      {message && (
        <Hint>
          <span style={{ overflowWrap: 'anywhere' }}>{message}</span>
        </Hint>
      )}
      {remove ? (
        <Hint>
          送信済みのファイルは残り、書き込み開始後は取り消せません。解除後に{dav ? 'サーバー側' : 'PCの中継設定'}で
          {keyLabel}を無効にしてください。
        </Hint>
      ) : (
        <>
          {!dav && (
            <Hint>
              PCでObsidianと専用の中継サーバーを起動してください。中継用の専用トークンを使います。プラグインのAPIキーは入力しないでください。
            </Hint>
          )}
          <Hint>
            確認用ファイルに乱数を書き込み、上書きが拒否されることと内容を確認します。終了後に手動で削除してください。
          </Hint>
          <Hint>
            <bdi style={{ overflowWrap: 'anywhere' }}>check-{id}.md</bdi>
          </Hint>
          <ion-item>
            <ion-input
              key={id}
              data-dav={dav ? 'password' : undefined}
              data-obs={dav ? undefined : 'password'}
              type="password"
              label={keyLabel}
              labelPlacement="stacked"
              autocomplete="off"
              autocapitalize="off"
              autocorrect="off"
              spellcheck={false}
              disabled={busy}
              onionInput={(e: Event) => {
                if (active() && !running.current) draft.current = evValue(e)
              }}
            />
          </ion-item>
          <ion-item>
            <ion-checkbox
              key={id}
              data-dav={dav ? 'confirm' : undefined}
              data-obs={dav ? undefined : 'confirm'}
              checked={checked}
              disabled={busy}
              onionChange={(e: Event) => check(evChecked(e))}
            >
              <span style={{ display: 'block', whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
                本人専用で共有がなく、上書き防止を設定済みです。{keyLabel}
                を使って確認用ファイルに2回書き込みを試し、読み戻して接続設定を保存します
              </span>
            </ion-checkbox>
          </ion-item>
        </>
      )}
      <ion-button disabled={busy || (!remove && !checked)} onClick={() => void perform()}>
        {dav
          ? remove
            ? 'WebDAVの接続を解除'
            : '接続を確認して保存'
          : remove
            ? 'Obsidian専用の接続を解除'
            : 'Obsidian接続を確認して保存'}
      </ion-button>
      <ion-button disabled={writing} fill="clear" onClick={lock}>
        キャンセル
      </ion-button>
    </div>
  )
}
