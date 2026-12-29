import { useRef, useState } from 'preact/hooks'
import { containsCredential, type Settings } from '../config'
import {
  authorizeDav,
  authorizeGithub,
  authorizeObsidian,
  type GithubGrant,
  revokeDav,
  revokeGithub,
  revokeObsidian,
  validDav,
  validGrant,
  validObsidian,
} from '../github-grants'
import { ambiguousFolderMode, type Mode } from '../modes'
import { vaultGrant } from '../vault'
import { evChecked, Hint } from './common'
import { useData, useEnv } from './env'
import { visible as visibleFolderName } from './folder-panel'
import { useRecords } from './people'
import { useExport } from './use-export'

type Selection = { mode: Mode; previous: GithubGrant | undefined; settings: Settings }
type Destination = 'github' | 'webdav' | 'obsidian'
export function GithubAuto({ settings, destination = 'github' }: { settings: Settings; destination?: Destination }) {
  const { store } = useEnv()
  const { modes } = useData()
  const [selected, select] = useState<Selection>()
  const [message, say] = useState('')
  const obs = destination === 'obsidian'
  const dav = destination !== 'github'
  const service = obs ? 'Obsidian' : dav ? 'WebDAV' : 'GitHub'
  const { value, notice } = useRecords(
    async () => ({
      grants: await (obs ? store.db.obsGrants : dav ? store.db.davGrants : store.db.githubGrants).toArray(),
      epoch: dav ? await (obs ? store.db.obsEpoch : store.db.davEpoch).get('current') : undefined,
    }),
    undefined,
    true,
  )
  const eligible = modes.filter((m) => vaultGrant(m, settings))
  if (settings.privateMode || !settings[destination]) return null
  if (dav && value?.epoch && value.epoch.revision !== settings[destination]?.revision)
    return (
      <Hint>{service}の自動送信を停止しています。保存先と権限を確認し、接続を解除してから接続し直してください。</Hint>
    )
  const target = settings.github?.destination
  const unsafe = dav
    ? !settings[destination] || containsCredential(settings[destination].origin, settings)
    : !target || [target.owner, target.repo, target.branch].some((s) => containsCredential(s, settings))
  return (
    <>
      <Hint>
        {service}
        への自動送信はモードごとに許可します。端末の保管庫への自動保存を先に有効にしてください。モードの再保存や接続の解除で許可は失効します。
      </Hint>
      {notice}
      {message && <Hint>{message}</Hint>}
      {value &&
        eligible.map((mode) => {
          const previous = value.grants.find((g) => g.mode === mode.id)
          const enabled = (obs ? validObsidian : dav ? validDav : validGrant)(previous, mode, settings)
          const visible = visibleFolderName(mode.name, settings) && !ambiguousFolderMode(mode, modes)
          const choosing =
            selected?.settings === settings &&
            selected.mode.id === mode.id &&
            selected.mode.name === mode.name &&
            selected.mode.vaultAuto?.revision === mode.vaultAuto?.revision &&
            selected.previous?.consent === previous?.consent
          return (
            <div key={mode.id}>
              <Hint>
                <bdi style={{ overflowWrap: 'anywhere' }}>
                  {visible ? mode.name : 'モード名を区別できません。名前を変更してください。'}
                </bdi>
                　{enabled ? '許可済み' : '未許可'}
              </Hint>
              {choosing && (enabled || (visible && !unsafe)) ? (
                <Confirm
                  selection={selected}
                  destination={destination}
                  enabled={enabled}
                  close={(result) => {
                    select(undefined)
                    say(result)
                  }}
                />
              ) : (
                (enabled || (visible && !unsafe)) && (
                  <ion-button
                    fill="outline"
                    onClick={() => {
                      say('')
                      select({ mode, settings, previous })
                    }}
                  >
                    {enabled ? service + '自動送信の解除へ' : service + '自動送信の確認へ'}
                  </ion-button>
                )
              )}
            </div>
          )
        })}
    </>
  )
}
function Confirm({
  selection,
  destination,
  enabled,
  close,
}: {
  selection: Selection
  destination: Destination
  enabled: boolean
  close: (s: string) => void
}) {
  const { store } = useEnv()
  const { mode, previous, settings } = selection
  const { anchor, active, lock } = useExport(
    settings,
    () => close(''),
    () => {},
  )
  const running = useRef(false)
  const [busy, set] = useState(false)
  const [checked, check] = useState(false)
  const target = settings.github?.destination
  const obs = destination === 'obsidian'
  const dav = destination !== 'github'
  const service = obs ? 'Obsidian' : dav ? 'WebDAV' : 'GitHub'
  async function submit() {
    if (!active() || running.current || (!enabled && !checked)) return
    running.current = true
    set(true)
    try {
      if (enabled && previous) await (obs ? revokeObsidian : dav ? revokeDav : revokeGithub)(store.db, previous)
      else if (await (dav ? store.verifyWebdav(settings, destination) : store.verifyGithub(settings)))
        await (obs ? authorizeObsidian : dav ? authorizeDav : authorizeGithub)(store.db, mode, previous?.consent, {
          settings,
          active,
        })
      else throw Error()
      if (active()) close(enabled ? '自動送信を解除しました。' : '次の会話から自動送信を許可しました。')
    } catch {
      if (active()) close(service + 'の許可を更新できませんでした。モードを確認し、必要なら接続し直してください。')
    }
  }
  return (
    <div ref={anchor}>
      <Hint>
        <bdi style={{ overflowWrap: 'anywhere' }}>
          {dav
            ? settings[destination]?.origin + (obs ? '/vault/G2/' : '/vault/　ユーザー名 g2')
            : target && (
                <>
                  {target.owner}/{target.repo}（ID {target.repoId}）　{target.branch}
                </>
              )}
        </bdi>
      </Hint>
      {enabled ? (
        <Hint>送信済みの内容は残ります。送信開始後の書き込みは取り消せません。</Hint>
      ) : (
        <>
          <Hint>
            次の会話から通常終了時に、このモードで新しく自動保存したマイクノートの全文を毎回、確認なしで平文で送ります。削除後も履歴が残り、共有・公開すると他の人に読まれるおそれがあります。
          </Hint>
          <Hint>
            複数の保存先を許可すると、それぞれに全文を送ります。同じ保管庫に複数の方法で送ると、重複や同名ファイルの競合が起きることがあります。画面を離れたり許可を解除したりしても送信開始後の書き込みは取り消せません。
          </Hint>
          {dav ? (
            <Hint>
              上書き防止の試験は接続時のみです。共有状態は検知できません。サーバー設定の変更前に自動送信を解除してください。
            </Hint>
          ) : (
            <Hint>Actionsや外部連携の変更をアプリでは確認できません。設定を変える前に自動送信を解除してください。</Hint>
          )}
          <ion-item>
            <ion-checkbox
              data-github={dav ? undefined : 'automatic'}
              data-obs={obs ? 'automatic' : undefined}
              data-dav={destination === 'webdav' ? 'automatic' : undefined}
              disabled={busy}
              checked={checked}
              onionChange={(e: Event) => check(evChecked(e))}
            >
              <span style={{ display: 'block', whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
                {dav
                  ? '本人専用の非公開先で、共有や外部連携がない状態を維持し、設定変更前に許可を解除します'
                  : '本人専用の非公開先で、共有、招待、Webhook、デプロイキー、その他の外部連携がなく、Actionsが無効なことを確認し、この状態を維持します'}
              </span>
            </ion-checkbox>
          </ion-item>
        </>
      )}
      <ion-button disabled={busy || (!enabled && !checked)} onClick={() => void submit()}>
        {enabled ? service + '自動送信を解除' : service + '自動送信を許可'}
      </ion-button>
      <ion-button disabled={busy} fill="clear" onClick={lock}>
        キャンセル
      </ion-button>
    </div>
  )
}
