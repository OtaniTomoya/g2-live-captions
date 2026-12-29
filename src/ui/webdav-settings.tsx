import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { containsCredential, type Settings } from '../config'
import { webdavOrigin } from '../providers'
import { webdav } from '../webdav'
import { evChecked, evValue, Hint } from './common'
import { useEnv } from './env'
import { GithubAuto } from './github-auto'
import { useExport } from './use-export'

export function WebdavSettings({ settings }: { settings: Settings }) {
  const { controller } = useEnv()
  const [editing, edit] = useState<Settings>()
  const [last, remember] = useState<string>()
  const record = settings.webdav
  const origin = webdavOrigin()
  if (controller.demo || (!record && (!origin || settings.privateMode || containsCredential(origin, settings))))
    return null
  return (
    <ion-list inset={true}>
      <ion-list-header>WebDAVへの接続</ion-list-header>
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
            <bdi style={{ overflowWrap: 'anywhere' }}>{origin}/vault/</bdi>　ユーザー名 g2
          </Hint>
        )}
      {last && !settings.privateMode && (
        <Hint>
          <bdi style={{ overflowWrap: 'anywhere' }}>直近の確認用ファイル　check-{last}.md</bdi>
          　自分の試験で作成したことを確かめてから手動で削除してください。
        </Hint>
      )}
      {editing === settings ? (
        <Editor remember={remember} settings={settings} close={() => edit(undefined)} />
      ) : (
        <ion-button fill="outline" onClick={() => edit(settings)}>
          {record ? 'WebDAVの接続を解除する' : 'WebDAVの接続設定'}
        </ion-button>
      )}
      {editing !== settings &&
        record &&
        origin === record.origin &&
        !settings.privateMode &&
        !containsCredential(origin, settings) && <GithubAuto dav settings={settings} />}
    </ion-list>
  )
}

function Editor({
  settings,
  close,
  remember,
}: {
  settings: Settings
  close: () => void
  remember: (id: string | undefined) => void
}) {
  const { store } = useEnv()
  const { anchor, signal, active, lock } = useExport(settings, close, () => {})
  const draft = useRef('')
  const running = useRef(false)
  const [busy, set] = useState(false)
  const [writing, commit] = useState(false)
  const [id, renew] = useState(() => crypto.randomUUID())
  const [checked, check] = useState(false)
  const [message, report] = useState('')
  const origin = webdavOrigin()
  const remove = !!settings.webdav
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
        if (!origin || origin !== webdavOrigin() || containsCredential(origin, settings)) return
        remember(id)
        const result = await webdav({
          kind: 'probe',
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
            unsafe: '専用パスワードと上書き防止の設定を確認してください。',
            access: 'ユーザー名、専用パスワードと権限を確認してください。',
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
      await store.update((current) => {
        if (!active() || current !== settings || (!remove && (!origin || origin !== webdavOrigin()))) throw Error()
        return {
          ...current,
          webdav: remove || !origin ? null : { origin, apiKey: password, revision: crypto.randomUUID() },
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
          送信済みのファイルは残り、書き込み開始後は取り消せません。解除後にサーバー側で専用パスワードを無効にしてください。
        </Hint>
      ) : (
        <>
          <Hint>
            確認用ファイルに乱数を書き込み、上書きが拒否されることと内容を確認します。終了後に手動で削除してください。
          </Hint>
          <Hint>
            <bdi style={{ overflowWrap: 'anywhere' }}>check-{id}.md</bdi>
          </Hint>
          <ion-item>
            <ion-input
              key={id}
              data-dav="password"
              type="password"
              label="専用パスワード"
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
              data-dav="confirm"
              checked={checked}
              disabled={busy}
              onionChange={(e: Event) => check(evChecked(e))}
            >
              <span style={{ display: 'block', whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
                本人専用で共有がなく、上書き防止を設定済みです。専用パスワードを使って確認用ファイルに2回書き込みを試し、読み戻して接続設定を保存します
              </span>
            </ion-checkbox>
          </ion-item>
        </>
      )}
      <ion-button disabled={busy || (!remove && !checked)} onClick={() => void perform()}>
        {remove ? 'WebDAVの接続を解除' : '接続を確認して保存'}
      </ion-button>
      <ion-button disabled={writing} fill="clear" onClick={lock}>
        キャンセル
      </ion-button>
    </div>
  )
}
