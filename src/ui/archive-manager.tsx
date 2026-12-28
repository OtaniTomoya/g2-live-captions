import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { archiveCredential, recoverySecret } from '../archive-protocol'
import { type ArchiveCatalog, archiveMessage, loadCatalog } from '../audio/archive-catalog'
import { ArchiveFailure, type RemoteInterval } from '../audio/archive-client'
import { RestoreFailure, restoreInterval } from '../audio/archive-restore'
import { archiveOrigin } from '../providers'
import { evValue, Hint } from './common'
import { useController, useData, useEnv } from './env'

export function ArchiveManager() {
  const origin = archiveOrigin()
  const { settings } = useData()
  const { live } = useController()
  const [open, set] = useState(false)
  if (!origin) return null
  return (
    <ion-list inset={true}>
      <ion-list-header>録音のクラウド保管</ion-list-header>
      <Hint>
        保管先は <span style={{ overflowWrap: 'anywhere' }}>{origin}</span>{' '}
        です。保管先には録音の日時や長さが伝わります。端末への保存とは別に管理します。
      </Hint>
      {settings.privateMode || live ? (
        <Hint>プライベートモードをオフにして、会話を終了してから開いてください。</Hint>
      ) : open ? (
        <Unlocked key={origin} origin={origin} close={() => set(false)} />
      ) : (
        <ion-button onClick={() => set(true)}>保管先を管理</ion-button>
      )}
    </ion-list>
  )
}
function Unlocked({ origin, close }: { origin: string; close: () => void }) {
  const { nav, controller, store, overlays } = useEnv()
  const [secret, changeSecret] = useState('')
  const [key, edit] = useState('')
  const [catalog, display] = useState<ArchiveCatalog>()
  const [message, report] = useState('')
  const [busy, wait] = useState(false)
  const anchor = useRef<HTMLElement>(null)
  const running = useRef(false)
  const [life] = useState(() => new AbortController())
  const { signal } = life
  const active = () =>
    !signal.aborted &&
    !document.hidden &&
    store.active() &&
    !store.get().settings.privateMode &&
    !controller.getState().live &&
    nav.current() === 'settings' &&
    origin === archiveOrigin() &&
    !controller.playbackSignal?.aborted
  const lock = () => {
    life.abort()
    changeSecret('')
    edit('')
    display(undefined)
    close()
  }
  useLayoutEffect(() => {
    const check = () => {
      if (!active()) lock()
    }
    const off = [nav.subscribe(lock), store.subscribe(check), controller.subscribe(check)]
    const page = anchor.current?.closest('.ion-page')
    page?.addEventListener('ionViewWillLeave', lock)
    const playback = controller.playbackSignal
    playback?.addEventListener('abort', lock)
    window.addEventListener('pagehide', lock)
    document.addEventListener('visibilitychange', check)
    check()
    return () => {
      life.abort()
      for (const f of off) f()
      page?.removeEventListener('ionViewWillLeave', lock)
      playback?.removeEventListener('abort', lock)
      window.removeEventListener('pagehide', lock)
      document.removeEventListener('visibilitychange', check)
    }
  }, [life, controller, nav, store])
  async function recover(row: RemoteInterval) {
    if (!active() || running.current || !catalog?.groups.some((g) => g.rows.includes(row))) return
    if (!recoverySecret.safeParse(secret).success || secret.slice(5) === key.slice(5))
      return report('認証キーとは別の復号キーを確認してください。')
    running.current = true
    wait(true)
    report('')
    try {
      const ok = await overlays.confirm({
        header: 'この区間を端末に復元しますか',
        message:
          (row.complete ? '' : '未完了です。一覧を読み込んだ時点までの音声だけを復元します。') +
          new Date(row.created).toLocaleString('ja-JP') +
          '受付の約' +
          Math.ceil(row.samples / 16000) +
          '秒を、暗号化を解除して端末に保存します。会話の自動削除後も残ります。復元に時間がかかります。画面を開いたままお待ちください。不要になったら手動で削除してください。',
        confirm: '端末に復元',
        signal,
      })
      if (!ok || !active()) return
      changeSecret('')
      await restoreInterval(store.db, { origin, apiKey: key }, row, secret, signal, active)
      if (active()) report('端末に復元しました。この画面の下で再生できます。')
    } catch (error) {
      if (!active()) return
      if (error instanceof RestoreFailure)
        report(
          {
            duplicate: 'この区間はすでに端末にあります。再取得するには先に端末のコピーを削除してください。',
            capacity: '端末の録音上限（合計2時間）を超えます。',
            storage: '保存できませんでした。端末の空き容量を確認してください。',
            cleanup: '中断した録音が残っています。端末から削除してください。',
          }[error.reason],
        )
      else if (error instanceof ArchiveFailure && error.reason === 'decrypt')
        report('復号キーが異なるか、録音が破損しています。')
      else report(archiveMessage(error, false))
    } finally {
      running.current = false
      if (active()) wait(false)
    }
  }
  async function run(target?: string | null) {
    if (!active() || running.current) return
    changeSecret('')
    const removing = target !== undefined
    if (!archiveCredential.safeParse(key).success)
      return report('保管先の認証キーを確認してください。復号キーは使えません。')
    running.current = true
    wait(true)
    report('')
    try {
      if (target === undefined) {
        display(undefined)
        const result = await loadCatalog(store.db, { origin, apiKey: key }, signal, active)
        if (active()) display(result)
      } else if (catalog) {
        const all = target === null
        const n = catalog.groups.findIndex((g) => g.id === target) + 1
        const ok = await overlays.confirm({
          header: all ? '保管先の録音をすべて削除しますか' : `保管先の録音 ${n} を削除しますか`,
          message:
            (all
              ? '他の端末から保存した録音も含め、保管先の全件を削除します。'
              : 'この会話の全区間を保管先から削除します。') +
            '転送中の区間も削除されます。元に戻せません。端末内の音声は残ります。',
          confirm: all ? '保管先から全件削除' : '保管先から削除',
          destructive: true,
          signal,
        })
        if (!ok || !active()) return
        display(undefined)
        await catalog.remove(target)
        if (active()) report('保管先から削除しました。一覧を再読み込みしてください。')
      }
    } catch (error) {
      if (active()) {
        display(undefined)
        report(archiveMessage(error, removing))
      }
    } finally {
      running.current = false
      if (active()) wait(false)
    }
  }
  return (
    <>
      <Hint>認証キーはこの画面でのみ使います。画面を離れるとロックします。</Hint>
      <ion-item ref={anchor}>
        <ion-input
          label="保管先の認証キー"
          labelPlacement="stacked"
          type="password"
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck={false}
          value={key}
          disabled={busy}
          onionInput={(e: Event) => {
            if (!running.current && active()) {
              changeSecret('')
              edit(evValue(e).trim())
              display(undefined)
              report('')
            }
          }}
        />
      </ion-item>
      <ion-button disabled={busy} onClick={() => void run()}>
        一覧を読み込む
      </ion-button>
      <ion-button fill="clear" onClick={lock}>
        閉じてロック
      </ion-button>
      {busy && (
        <Hint>処理しています。閉じると通信を中断します。削除を中断した場合は次回の一覧で結果を確認してください。</Hint>
      )}
      {message && (
        <div role="status">
          <Hint>{message}</Hint>
        </div>
      )}
      {catalog && (
        <>
          {catalog.groups.length === 0 && (
            <Hint>保管先に録音はありません。全件削除すると、以前の一覧に基づく新規転送も拒否します。</Hint>
          )}
          {catalog.groups.some((g) => g.rows.some((r) => r.blocks)) && (
            <ion-item>
              <ion-input
                label="復元用の復号キー"
                labelPlacement="stacked"
                type="password"
                autocomplete="off"
                autocapitalize="off"
                autocorrect="off"
                spellcheck={false}
                disabled={busy}
                value={secret}
                onionInput={(e: Event) => {
                  if (active() && !running.current) changeSecret(evValue(e).trim())
                }}
              />
            </ion-item>
          )}
          {catalog.groups.map((g, i) => (
            <ion-item key={g.id}>
              <ion-label class="ion-text-wrap">
                録音 {i + 1} ・ {g.pending ? '削除待ち' : g.local ? 'この端末の会話' : 'この端末に紐付けのない録音'}
                {g.rows.map((r) => (
                  <p key={r.interval}>
                    {new Date(r.created).toLocaleString('ja-JP')} 開始 ・ {Math.ceil(r.samples / 16000)}秒 ・{' '}
                    {r.complete ? '完了' : '未完了'}
                    <br />
                    期限 {new Date(r.expires).toLocaleString('ja-JP')}
                    {r.blocks > 0 && (
                      <ion-button disabled={busy} onClick={() => void recover(r)}>
                        この区間を復元
                      </ion-button>
                    )}
                  </p>
                ))}
                <ion-button fill="clear" color="danger" disabled={busy} onClick={() => void run(g.id)}>
                  {g.pending ? '削除を再試行' : '保管先から削除'}
                </ion-button>
              </ion-label>
            </ion-item>
          ))}
          <ion-button color="danger" fill="outline" disabled={busy} onClick={() => void run(null)}>
            保管先から全件削除
          </ion-button>
        </>
      )}
    </>
  )
}
