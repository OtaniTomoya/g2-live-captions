import { liveQuery } from 'dexie'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { type Settings, transientKeyConflict } from '../config'
import { inspectDigest } from '../digest-client'
import { type DigestLedger, readDigest, resetMalformedDigest, setDigest } from '../digest-ledger'
import { digestOrigin } from '../providers'
import { Approval } from './chesly-settings'
import { evValue, Hint, WarnCard } from './common'
import { useEnv } from './env'
import { useExport } from './use-export'

const digestOutcomes = {
  reserved: '実行中または結果不明',
  unknown: '送信結果不明',
  skipped: '確認できず見送り',
  changed: '接続設定が変更されました。解除して再接続してください',
  unavailable: 'サービスを確認できません',
  accepted: 'メールサービスが受け付けました（到着は未確認）',
  blocked: '送信制限により見送り',
  expired: '時間または設定の確認が必要です',
  reset: '許可を初期化しました。24時間休止します',
}
export function DigestSettings({ settings }: { settings: Settings }) {
  const { store, overlays } = useEnv()
  const origin = digestOrigin()
  const service = settings.digest?.connection
  const [edit, open] = useState<{ settings: Settings; generation?: string | undefined }>()
  const [retry, refresh] = useState(0)
  const [status, set] = useState<{ row?: DigestLedger | undefined } | null>()
  useLayoutEffect(() => {
    const sub = liveQuery(() => readDigest(store.db)).subscribe({ next: (row) => set({ row }), error: () => set(null) })
    return () => sub.unsubscribe()
  }, [store, settings, retry])
  const row = status?.row
  const close = () => open(undefined)
  const failure = () => overlays.toast('朝メールの設定を変更できません。もう一度確認してください。', 'danger')
  if (!origin && !service && !row?.grant) return null
  if (edit?.settings === settings && origin && settings.chesly && !settings.privateMode) {
    if (!service) return <Connect settings={settings} origin={origin} close={close} />
    if (status && !row?.grant && edit.generation === row?.generation && origin === service.origin)
      return <Approval mail settings={settings} generation={edit.generation} close={close} />
  }
  return (
    <>
      <Hint>
        朝メール ・{' '}
        {!status ? '確認中' : row?.grant ? '許可済み（' + row.grant.accounts.length + '件の受信箱）' : 'オフ'}
      </Hint>
      {status === null && <WarnCard>朝メールの許可を読み込めません。設定を確認してください。</WarnCard>}
      {status === null && !service && (
        <ion-button
          expand="block"
          onClick={() =>
            void resetMalformedDigest(store.db, store.active)
              .catch(failure)
              .finally(() => refresh((n) => n + 1))
          }
        >
          破損した許可を初期化して再確認
        </ion-button>
      )}
      {service && (
        <Hint>
          {service.origin} ・ {service.zone}{' '}
          の朝6時から正午前にアプリを開いている間だけ確認します。前回から18時間以内と同じ日の再送はありません。
        </Hint>
      )}
      {row?.last && (
        <Hint>
          {row.last.day} ・ {digestOutcomes[row.last.outcome]}
        </Hint>
      )}
      {row?.grant && (
        <ion-button
          expand="block"
          color="danger"
          fill="clear"
          onClick={() => void setDigest(store.db, row.generation, null, store.active).catch(failure)}
        >
          朝メールを停止
        </ion-button>
      )}
      {service && (
        <ion-button
          expand="block"
          color="danger"
          fill="clear"
          onClick={() =>
            void store.updateVaultConnection(settings, store.active, (s) => ({ ...s, digest: null })).catch(failure)
          }
        >
          朝メールを停止して接続を解除
        </ion-button>
      )}
      {service && service.origin !== origin && <WarnCard>このビルドでは保存した接続先を使えません。</WarnCard>}
      {status &&
        !row?.grant &&
        settings.chesly &&
        !settings.privateMode &&
        origin &&
        (!service || origin === service.origin) && (
          <ion-button expand="block" onClick={() => open({ settings, generation: row?.generation })}>
            {service ? '朝メールを設定' : '朝メールに接続'}
          </ion-button>
        )}
    </>
  )
}
function Connect({ settings, origin, close }: { settings: Settings; origin: string; close: () => void }) {
  const { store } = useEnv()
  const { anchor, active, lock, signal } = useExport(settings, close, () => {})
  const [start] = useState(() => ({ wall: Date.now(), tick: performance.now() }))
  const current = () =>
    active() &&
    origin === digestOrigin() &&
    Date.now() >= start.wall &&
    Date.now() - start.wall < 300000 &&
    performance.now() - start.tick < 300000
  const token = useRef('')
  const input = useRef<HTMLIonInputElement | null>(null)
  const [preview, show] = useState<Awaited<ReturnType<typeof inspectDigest>>>()
  const [busy, wait] = useState(false)
  const running = useRef(false)
  const [error, say] = useState('')
  useLayoutEffect(() => {
    const timer = window.setTimeout(lock, 300000)
    return () => {
      window.clearTimeout(timer)
      token.current = ''
      if (input.current) input.current.value = ''
    }
  }, [signal])
  async function perform() {
    if (!current()) return lock()
    if (running.current) return
    running.current = true
    wait(true)
    say('')
    const apiKey = token.current
    token.current = ''
    if (input.current) input.current.value = ''
    try {
      if (transientKeyConflict(apiKey, settings)) throw Error()
      const binding = await inspectDigest(
        { settings, signal, current, verify: () => store.verifyChesly(settings, null) },
        { origin, apiKey },
      )
      if (!current()) return lock()
      if (!binding) throw Error()
      if (!preview) {
        token.current = apiKey
        return show(binding)
      }
      if (preview.pin !== binding.pin || preview.zone !== binding.zone) throw Error()
      await store.updateVaultConnection(settings, current, (s) => ({
        ...s,
        digest: { revision: crypto.randomUUID(), connection: { origin, apiKey, ...binding } },
      }))
      close()
    } catch {
      if (!current()) return lock()
      show(undefined)
      say('専用キーとサービスの設定、保存状態を確認してください。')
    } finally {
      running.current = false
      wait(false)
    }
  }
  return (
    <div ref={anchor}>
      <Hint>
        {origin}{' '}
        に朝メール専用キーを送り、接続を確認します。入力は5分または画面を離れると消えます。保存だけでは配信されません。
      </Hint>
      {preview ? (
        <WarnCard>
          タイムゾーン　{preview.zone}
          。サービスの宛先が自分だけであることを確認してください。再確認後、キーと接続情報を端末に保存します。
        </WarnCard>
      ) : (
        <ion-item>
          <ion-input
            label="朝メール専用キー"
            labelPlacement="stacked"
            type="password"
            disabled={busy}
            autocomplete="off"
            autocorrect="off"
            autocapitalize="off"
            spellcheck={false}
            ref={input}
            onionInput={(e: Event) => {
              if (current() && !running.current) token.current = evValue(e)
            }}
          />
        </ion-item>
      )}
      {error && <WarnCard>{error}</WarnCard>}
      <ion-button expand="block" disabled={busy} onClick={() => void perform()}>
        {preview ? '本人宛を確認して保存' : '朝メールの接続を確認'}
      </ion-button>
      <ion-button expand="block" fill="clear" onClick={lock}>
        キャンセル
      </ion-button>
    </div>
  )
}
