import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { type Discovery, discoverChesly } from '../chesly'
import type { Settings } from '../config'
import { DailySettings } from './chesly-settings'
import { evValue, Hint, Page, WarnCard } from './common'
import { DigestSettings } from './digest-settings'
import { useData, useEnv } from './env'
import { useExport } from './use-export'

const issues = {
  access: 'キーとアクセス権を確認してください。',
  plan: 'Chesly の API プランを確認してください。',
  unsafe: '専用キーと受信箱の情報を確認してください。',
  cancelled: '確認を中断しました。設定を確認してください。',
  rate: '利用上限に達しました。時間をおいてください。',
  unavailable: '受信箱を確認できません。通信と接続設定を確認してください。',
  changed: '権限または受信箱が変わりました。接続を確認し直してください。',
}
const states = { connected: '接続中', disconnected: '未接続', needs_attention: '要確認' }
const scope = { read: '読み取り専用', full: 'フルアクセス（送信・変更を含む）' }
type Edit = { settings: Settings; unlink: boolean }
export function CheslyPage() {
  const { settings } = useData()
  const { controller } = useEnv()
  const [edit, open] = useState<Edit>()
  const saved = settings.chesly
  return (
    <Page title="受信箱（Chesly）" back>
      {controller.demo ? (
        <Hint>デモでは利用できません。</Hint>
      ) : edit?.settings === settings ? (
        <Editor edit={edit} close={() => open(undefined)} />
      ) : (
        <>
          <Hint>
            {saved ? '連携済み ・ ' + scope[saved.owner.scope] : '未連携です。Chesly 専用キーを用意してください。'}
          </Hint>
          {settings.privateMode ? (
            <Hint>プライベートモードでは受信箱を取得できません。</Hint>
          ) : (
            <ion-button expand="block" onClick={() => open({ settings, unlink: false })}>
              {saved ? '接続を再確認' : '接続を設定'}
            </ion-button>
          )}
          <DailySettings settings={settings} />
          <DigestSettings settings={settings} />
          {saved && (
            <ion-button color="danger" fill="clear" expand="block" onClick={() => open({ settings, unlink: true })}>
              連携を解除
            </ion-button>
          )}
        </>
      )}
    </Page>
  )
}
function Editor({ edit: { settings, unlink }, close }: { edit: Edit; close: () => void }) {
  const { store } = useEnv()
  const { anchor, active, signal, lock } = useExport(settings, close, () => {})
  const saved = settings.chesly
  const [start] = useState(() => ({ wall: Date.now(), clock: performance.now() }))
  const current = () =>
    active() && Date.now() >= start.wall && Date.now() - start.wall < 300000 && performance.now() - start.clock < 300000
  const key = useRef('')
  const input = useRef<HTMLIonInputElement | null>(null)
  const running = useRef(false)
  const [busy, wait] = useState(false)
  const [error, say] = useState('')
  const [preview, show] = useState<Extract<Discovery, { owner: unknown }>>()
  useLayoutEffect(() => {
    const timer = window.setTimeout(lock, 300000)
    return () => {
      window.clearTimeout(timer)
      key.current = ''
      if (input.current) input.current.value = ''
    }
  }, [signal])
  async function perform() {
    if (!current()) return lock()
    if (running.current) return
    running.current = true
    wait(true)
    say('')
    try {
      if (unlink) {
        await store.updateVaultConnection(settings, current, (s) => ({ ...s, chesly: null }))
        return
      }
      const token = saved?.apiKey ?? key.current
      key.current = ''
      if (input.current) input.current.value = ''
      const result = await discoverChesly({
        token,
        settings,
        current,
        signal,
        verify: () => store.vaultSettingsCurrent(settings),
        expected: saved?.owner ?? preview?.owner,
      })
      if (!current()) return lock()
      if ('error' in result) {
        show(undefined)
        return say(issues[result.error])
      }
      if (!preview || saved) {
        if (!saved) key.current = token
        return show(result)
      }
      show(undefined)
      if (JSON.stringify(result) !== JSON.stringify(preview)) return say(issues.changed)
      await store.updateVaultConnection(settings, current, (s) => ({
        ...s,
        chesly: { apiKey: token, owner: result.owner, revision: crypto.randomUUID() },
      }))
    } catch {
      if (current()) say('端末への保存に失敗しました。設定を確認してください。')
    } finally {
      running.current = false
      wait(false)
    }
  }
  return (
    <div ref={anchor}>
      <ion-list inset>
        {unlink ? (
          <Hint>この端末のキーを消去します。キー自体は Chesly で無効にしてください。</Hint>
        ) : (
          <>
            <Hint>
              api.chesly.app
              に専用キーを送り、権限とすべての受信箱の一覧を確認します。メッセージ本文は取得しません。入力と一覧は画面を離れるか5分で消えます。
            </Hint>
            {!saved && !preview && (
              <ion-item>
                <ion-input
                  label="Chesly API キー"
                  labelPlacement="stacked"
                  disabled={busy}
                  type="password"
                  autocomplete="off"
                  autocorrect="off"
                  autocapitalize="off"
                  spellcheck={false}
                  ref={input}
                  onionInput={(e: Event) => {
                    if (current() && !running.current) key.current = evValue(e)
                  }}
                />
              </ion-item>
            )}
            {preview && (
              <>
                <Hint>
                  {scope[preview.owner.scope]} ・ 受信箱 {preview.accounts.length} 件
                </Hint>
                {preview.owner.scope === 'full' && (
                  <WarnCard>
                    このキーはメッセージの送信や変更もできます。閲覧だけなら読み取り専用キーをお勧めします。
                  </WarnCard>
                )}
                {preview.accounts.map((a) => (
                  <ion-item key={a.id}>
                    <ion-label class="ion-text-wrap">
                      {a.display_name ?? '名称なし'}
                      <p>
                        {a.network} ・ {states[a.status]}
                      </p>
                    </ion-label>
                  </ion-item>
                ))}
                {!saved && (
                  <Hint>
                    権限と一覧を再確認し、キーと識別情報を端末に保存します。受信箱名は保存しません。自動処理はすべてオフです。
                  </Hint>
                )}
              </>
            )}
          </>
        )}
        {error && <WarnCard>{error}</WarnCard>}
        {!(saved && preview) && (
          <ion-button expand="block" disabled={busy} onClick={() => void perform()}>
            {busy ? '処理中' : unlink ? '解除する' : preview ? '再確認して保存' : '権限と受信箱を確認'}
          </ion-button>
        )}
        <ion-button fill="clear" expand="block" onClick={lock}>
          閉じる
        </ion-button>
      </ion-list>
    </div>
  )
}
