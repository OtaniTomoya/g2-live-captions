import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { archiveCredential, recoverySecret } from '../archive-protocol'
import { archiveMessage } from '../audio/archive-catalog'
import { newRecoverySecret } from '../audio/archive-cipher'
import type { RecordingChoice } from '../audio/archive-prepare'
import { archiveOrigin } from '../providers'
import { evValue, Hint, WarnCard } from './common'
import type { LiveSession } from './controller'
import { useEnv } from './env'

export const recordingNotice =
  '録音できる場所で全員の同意を得た場合だけ開始し、参加者が増える前に停止してください。端末には会話ごとに最大1時間、合計2時間まで保存できます。'

export function TransferStatus({ live }: { live: LiveSession }) {
  const { controller } = useEnv()
  if (live.transferring)
    return (
      <>
        <Hint>
          {live.archiving
            ? '端末に録音し、保管先にも転送中です。'
            : '残りの音声を転送中です。最長20秒間、この画面を開いたままにしてください。'}
        </Hint>
        <ion-button color="danger" fill="outline" onClick={() => controller.cancelAudioTransfer?.()}>
          転送だけ中止
        </ion-button>
      </>
    )
  if (live.transferResult === 'complete') return <Hint>保管先への転送が完了しました。</Hint>
  if (live.transferResult === 'empty') return <Hint>転送する音声がありませんでした。</Hint>
  if (live.transferResult)
    return (
      <WarnCard>
        {live.transferResult === 'interrupted' ? '転送を中断しました。' : '転送に失敗しました。'}
        {live.archiving ? '端末には録音中です。' : ''}
        保管先に途中まで残っている場合があります。設定の「保存した音声」で確認してください。
      </WarnCard>
    )
  return null
}

export function CloudRecording({ token }: { token: string }) {
  const origin = archiveOrigin()
  const [open, set] = useState(false)
  if (!origin) return null
  return open ? (
    <Form origin={origin} token={token} close={() => set(false)} />
  ) : (
    <ion-button expand="block" fill="outline" onClick={() => set(true)}>
      端末とクラウドに録音する
    </ion-button>
  )
}
function Form({ token, origin, close }: { token: string; origin: string; close: () => void }) {
  const { nav, overlays, controller, store } = useEnv()
  const [job] = useState(() => new AbortController())
  const [apiKey, edit] = useState('')
  const [secret, change] = useState('')
  const [generated, show] = useState('')
  const [days, keep] = useState<RecordingChoice['days']>(1)
  const [notice, report] = useState('')
  const [busy, wait] = useState(false)
  const running = useRef(false)
  const anchor = useRef<HTMLDivElement>(null)
  const active = () =>
    !job.signal.aborted &&
    !document.hidden &&
    store.active() &&
    !store.get().settings.privateMode &&
    controller.getState().live?.audioConsent === token &&
    origin === archiveOrigin() &&
    !controller.playbackSignal?.aborted
  const cancel = () => {
    job.abort()
    close()
  }
  useLayoutEffect(() => {
    const page = anchor.current?.closest('.ion-page')
    const lifetime = controller.playbackSignal
    const check = () => {
      if (!active()) cancel()
    }
    const off = [nav.subscribe(cancel), store.subscribe(check), controller.subscribe(check)]
    page?.addEventListener('ionViewWillLeave', cancel)
    window.addEventListener('pagehide', cancel)
    document.addEventListener('visibilitychange', check)
    lifetime?.addEventListener('abort', cancel)
    check()
    return () => {
      job.abort()
      for (const f of off) f()
      page?.removeEventListener('ionViewWillLeave', cancel)
      window.removeEventListener('pagehide', cancel)
      document.removeEventListener('visibilitychange', check)
      lifetime?.removeEventListener('abort', cancel)
    }
  }, [job, nav, controller, store])
  async function start() {
    if (!active() || running.current) return
    if (!archiveCredential.safeParse(apiKey).success) return report('保管先の認証キーを確認してください。')
    if (
      !recoverySecret.safeParse(secret).success ||
      secret.slice(5) === apiKey.slice(5) ||
      (generated && secret !== generated)
    )
      return report('認証キーとは別の復号キーを正しく入力してください。')
    running.current = true
    wait(true)
    report('')
    try {
      const mic = controller.getState().live?.mic === 'phone' ? 'スマホ' : 'グラス'
      const ok = await overlays.confirm({
        header: '全員が録音と転送に同意しましたか',
        message:
          mic +
          'のマイクで、接続後からの音声を端末に保存し、暗号化して ' +
          origin +
          ' に転送します。保管期間は' +
          days +
          '日です。' +
          recordingNotice,
        confirm: '全員の同意を確認して開始',
        signal: job.signal,
      })
      if (!ok || !active()) return cancel()
      const started = await controller.beginCloudArchive?.(
        token,
        { service: { origin, apiKey }, secret, days },
        job.signal,
      )
      if (!started && active()) report('開始できませんでした。会話とマイクの状態を確認してください。')
    } catch (error) {
      if (active()) report(archiveMessage(error, false))
    } finally {
      running.current = false
      if (active()) wait(false)
    }
  }
  return (
    <div ref={anchor} data-recording-form="">
      <Hint>
        端末には暗号化せず保存します。専用の保管先 <span style={{ overflowWrap: 'anywhere' }}>{origin}</span>{' '}
        には暗号化した音声と録音日時・長さが伝わります。前面でのみ転送します。停止後も最長20秒送信します。端末と保管先の音声は設定の「保存した音声」で別々に削除してください。
      </Hint>
      <ion-item>
        <ion-select
          label="保管先での保存期間"
          value={String(days)}
          okText="決定"
          cancelText="キャンセル"
          disabled={busy}
          onionChange={(e: Event) => {
            const n = Number(evValue(e))
            if (n === 1 || n === 7 || n === 30) keep(n)
          }}
        >
          {[1, 7, 30].map((n) => (
            <ion-select-option key={n} value={String(n)}>
              {n}日
            </ion-select-option>
          ))}
        </ion-select>
      </ion-item>
      <ion-item>
        <ion-input
          label="保管先の認証キー"
          labelPlacement="stacked"
          type="password"
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck={false}
          disabled={busy}
          value={apiKey}
          onionInput={(e: Event) => edit(evValue(e).trim())}
        />
      </ion-item>
      <Hint>
        復号キーは端末に保存されません。失くすと保管先の音声を復元できません。手元の復号キーを使うか、新しく作って安全な場所に控えてください。
      </Hint>
      {generated ? (
        <>
          <Hint>新しい復号キー</Hint>
          <div style={{ overflowWrap: 'anywhere', userSelect: 'text' }}>{generated}</div>
        </>
      ) : (
        <ion-button
          fill="clear"
          disabled={busy}
          onClick={() => {
            try {
              show(newRecoverySecret())
              change('')
            } catch {
              report('復号キーを作れませんでした。')
            }
          }}
        >
          復号キーを作成して表示
        </ion-button>
      )}
      <ion-item>
        <ion-input
          label={generated ? '控えた復号キーを再入力' : '復号キー'}
          labelPlacement="stacked"
          type="password"
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck={false}
          disabled={busy}
          value={secret}
          onionInput={(e: Event) => change(evValue(e).trim())}
        />
      </ion-item>
      {notice && <WarnCard>{notice}</WarnCard>}
      {busy && <Hint>開始を確認中です。まだ録音していません。</Hint>}
      <ion-button disabled={busy} onClick={() => void start()}>
        録音と転送の確認へ
      </ion-button>
      <ion-button fill="clear" onClick={cancel}>
        取り消す
      </ion-button>
    </div>
  )
}
