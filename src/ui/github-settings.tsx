import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { containsCredential, type Settings } from '../config'
import { sameDestination } from '../github-connection'
import { type GithubDestination, inspectGithub } from '../github-vault'
import { evChecked, evValue, Hint } from './common'
import { useEnv } from './env'
import { GithubAuto } from './github-auto'
import { useExport } from './use-export'

export function GithubSettings({ settings }: { settings: Settings }) {
  const { controller } = useEnv()
  const [editing, set] = useState<Settings>()
  const record = settings.github
  if (controller.demo || (settings.privateMode && !record)) return null
  return (
    <ion-list inset={true}>
      <ion-list-header>GitHubへの接続</ion-list-header>
      <Hint>
        {record ? '接続設定を保存済みです。' : '未設定です。'}接続の確認や保存だけでノートを送ることはありません。
      </Hint>
      {record && !settings.privateMode && <Target value={record.destination} settings={settings} />}
      {record && !settings.privateMode && editing !== settings && (
        <GithubAuto key={record.revision} settings={settings} />
      )}
      {editing === settings ? (
        <Editor settings={settings} close={() => set(undefined)} />
      ) : (
        <ion-button fill="outline" onClick={() => set(settings)}>
          {record ? 'GitHubの接続を解除する' : 'GitHubの接続設定'}
        </ion-button>
      )}
    </ion-list>
  )
}
export function Target({ value, settings }: { value: GithubDestination; settings: Settings }) {
  if ([value.owner, value.repo, value.branch].some((v) => containsCredential(v, settings)))
    return <Hint>接続先を安全に表示できません。</Hint>
  return (
    <Hint>
      <bdi style={{ overflowWrap: 'anywhere' }}>
        {value.owner}/{value.repo}（ID {value.repoId}）
      </bdi>
      <br />
      ブランチ　<bdi style={{ overflowWrap: 'anywhere' }}>{value.branch}</bdi>
    </Hint>
  )
}
function Editor({ settings, close }: { settings: Settings; close: () => void }) {
  const { store } = useEnv()
  const { anchor, signal, active, lock } = useExport(settings, close, () => {})
  const [error, report] = useState('')
  const [busy, set] = useState(false)
  const running = useRef(false)
  const [writing, commit] = useState(false)
  const draft = useRef({ owner: '', repo: '', token: '' })
  const [target, choose] = useState<GithubDestination>()
  const clear = () => {
    draft.current = { owner: '', repo: '', token: '' }
  }
  useLayoutEffect(() => clear, [])
  const [scope, setScope] = useState(false)
  const [confirmed, confirm] = useState<GithubDestination>()
  const remove = !!settings.github
  async function perform() {
    if (!active() || running.current || (!remove && settings.privateMode)) return
    running.current = true
    set(true)
    report('')
    try {
      if (!remove && !target) {
        const { owner, repo, token } = draft.current
        const checked = await inspectGithub({ settings, token, active, signal }, owner, repo)
        if (!active()) return
        if (
          !checked.ok ||
          [checked.destination.owner, checked.destination.repo, checked.destination.branch].some((v) =>
            containsCredential(v, settings),
          )
        ) {
          report(
            '接続を確認できません。所有者名、リポジトリ名、非公開設定、共有相手、トークンの権限と有効期限を確認してください。',
          )
          return
        }
        choose(checked.destination)
        return
      }
      if (target) {
        if (!scope || !confirmed) return
        const checked = await inspectGithub(
          { settings, token: draft.current.token, active, signal },
          target.owner,
          target.repo,
        )
        if (!active()) return
        if (!checked.ok || !sameDestination(checked.destination, confirmed)) {
          clear()
          setScope(false)
          confirm(undefined)
          choose(undefined)
          report('保存先を再確認できませんでした。最初から接続を確認してください。')
          return
        }
      }
      commit(true)
      await store.update((current) => {
        if (current !== settings || !active()) throw Error()
        return {
          ...current,
          github:
            target && confirmed
              ? {
                  actionsDisabledFor: confirmed,
                  apiKey: draft.current.token,
                  destination: target,
                  revision: crypto.randomUUID(),
                }
              : null,
        }
      })
      lock()
    } catch {
      if (active()) report('接続設定を更新できませんでした。設定を確認し、もう一度お試しください。')
    } finally {
      running.current = false
      if (active()) {
        set(false)
        commit(false)
      }
    }
  }
  return (
    <div ref={anchor}>
      {remove ? (
        <Hint>
          この端末から接続先とトークンを削除します。GitHubのファイルと履歴は残ります。トークンはGitHubの設定で別途失効させてください。
        </Hint>
      ) : target ? (
        <>
          <Target value={target} settings={settings} />
          <Hint>
            このリポジトリだけに権限を付けたこと、共同編集者や招待中の人、デプロイキー、連携アプリ、ウェブフックがなく、Actionsが無効なことを確認してください。アプリではすべてを確認できません。
          </Hint>
          <ion-item>
            <ion-checkbox
              data-github="scope"
              checked={scope}
              disabled={busy}
              onionChange={(e: Event) => {
                if (active() && !running.current) setScope(evChecked(e))
              }}
            >
              <span style={{ display: 'block', whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
                短い有効期限を設定し、対象をこの1件、権限をContentsの読み書きとMetadataの読み取りに限定しました。共有や外部連携がないことも確認しました
              </span>
            </ion-checkbox>
          </ion-item>
          <ion-item>
            <ion-checkbox
              data-github="actions"
              checked={!!confirmed}
              disabled={busy}
              onionChange={(e: Event) => {
                if (active() && !running.current) confirm(evChecked(e) ? { ...target } : undefined)
              }}
            >
              <span style={{ display: 'block', whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
                このリポジトリのActionsを無効にしたことを確認しました
              </span>
            </ion-checkbox>
          </ion-item>
          <Hint>
            送信したノートは暗号化されず、削除後も履歴に残ります。送信中や送信後に公開・共有すると他の人にも読まれるおそれがあります。専用トークンをこの端末に保存します。
          </Hint>
        </>
      ) : (
        <>
          <Hint>
            本人専用の非公開リポジトリを用意し、最初にREADMEを作成してください。接続確認は api.github.com に送ります。
          </Hint>
          <Hint>
            有効期限の短い細かい権限設定の個人用トークン（Fine-grained）を使います。対象はこの1件だけ、Contents
            は読み書き、Metadata は読み取りに限定してください。
          </Hint>
          {(['owner', 'repo', 'token'] as const).map((field) => (
            <ion-item key={field}>
              <ion-input
                data-github={field}
                label={{ owner: '所有者のユーザー名', repo: 'リポジトリ名', token: '専用トークン' }[field]}
                labelPlacement="stacked"
                type={field === 'token' ? 'password' : 'text'}
                disabled={busy}
                autocomplete="off"
                autocapitalize="off"
                autocorrect="off"
                spellcheck={false}
                onionInput={(e: Event) => {
                  if (active() && !running.current && !target) draft.current[field] = evValue(e).trim()
                }}
              />
            </ion-item>
          ))}
        </>
      )}
      {error && <Hint>{error}</Hint>}
      <ion-button
        disabled={busy || (!!target && (!confirmed || !scope))}
        color={remove ? 'danger' : 'primary'}
        onClick={() => void perform()}
      >
        {remove ? '接続設定を削除' : target ? '確認して接続設定を保存' : 'GitHubへの接続を確認'}
      </ion-button>
      {busy && (
        <Hint>
          {writing
            ? '端末の接続設定を更新中です。画面を閉じても更新される場合があります。'
            : 'GitHubの接続先を確認中です。'}
        </Hint>
      )}
      <ion-button
        disabled={writing}
        fill="clear"
        onClick={() => {
          if (!writing) lock()
        }}
      >
        キャンセル
      </ion-button>
    </div>
  )
}
