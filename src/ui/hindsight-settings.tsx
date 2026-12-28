import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { validBookmarkConnection } from '../bookmarks'
import { bookmarkRecord, hindsightRecord, type Settings } from '../config'
import { validDestination } from '../hindsight'
import { bookmarkOrigin, hindsightOrigin } from '../providers'
import { evValue, Hint } from './common'
import { useData, useEnv } from './env'

export function HindsightSettings() {
  const { settings } = useData()
  const origin = hindsightOrigin()
  const saved = settings.hindsight
  const [editing, set] = useState<Settings>()
  if (!origin && !saved) return null
  return (
    <ion-list inset={true}>
      <ion-list-header>Hindsightへの書き込み</ion-list-header>
      {origin && (
        <Hint>
          接続先：<span style={{ overflowWrap: 'anywhere' }}>{origin}</span>
        </Hint>
      )}
      <Hint>
        {!saved ? (
          '未設定です。'
        ) : saved.origin !== origin ? (
          '以前の接続先は使えません。'
        ) : validDestination(saved, settings) ? (
          <>
            設定済みのバンク：<span style={{ overflowWrap: 'anywhere' }}>{saved.bank}</span>
          </>
        ) : (
          '設定を確認してください。'
        )}
      </Hint>
      <Hint>
        端末で会話や接続設定を削除しても、送信済みの内容はHindsightに残ります。必要な場合はHindsight側で削除してください。
      </Hint>
      {settings.privateMode && <Hint>プライベートモード中は接続設定の削除だけができます。</Hint>}
      {editing === settings ? (
        <Editor settings={settings} origin={origin} close={() => set(undefined)} />
      ) : (
        <ion-button disabled={settings.privateMode && !saved} onClick={() => set(settings)}>
          Hindsightの接続設定
        </ion-button>
      )}
    </ion-list>
  )
}

const names = { raindrop: 'Raindrop', karakeep: 'Karakeep' }
type Service = keyof typeof names
export function BookmarkSettings({ service }: { service: Service }) {
  const { settings } = useData()
  const origin = bookmarkOrigin(service)
  const row = settings.bookmarks[service]
  const [editing, set] = useState<Settings>()
  if (!origin && !row) return null
  return (
    <ion-list inset={true}>
      <ion-list-header>{names[service]}のブックマーク</ion-list-header>
      {origin && (
        <Hint>
          接続先：<span style={{ overflowWrap: 'anywhere' }}>{origin}</span>
        </Hint>
      )}
      <Hint>
        {!row
          ? '未設定です。'
          : validBookmarkConnection(row, settings)
            ? '設定済みです。'
            : '以前の接続設定は使えません。'}
      </Hint>
      <Hint>
        検索語を入力して検索すると、接続先にその語を送ります。このアプリはブックマークの読み取りだけに使います。キーには書き込み権限もある場合があります。
      </Hint>
      {settings.privateMode && <Hint>プライベートモード中は接続設定の削除だけができます。</Hint>}
      {editing === settings ? (
        <Editor service={service} settings={settings} origin={origin} close={() => set(undefined)} />
      ) : (
        <ion-button disabled={settings.privateMode && !row} onClick={() => set(settings)}>
          {names[service]}の接続設定
        </ion-button>
      )}
    </ion-list>
  )
}
function Editor({
  service,
  settings,
  origin,
  close,
}: {
  service?: Service
  settings: Settings
  origin: string | undefined
  close: () => void
}) {
  const { store, controller, nav, overlays } = useEnv()
  const anchor = useRef<HTMLDivElement>(null)
  const [life] = useState(() => new AbortController())
  const { signal } = life
  const draft = useRef({ bank: '', apiKey: '' })
  const running = useRef(false)
  const [busy, wait] = useState(false)
  const [error, report] = useState('')
  const active = () =>
    !signal.aborted &&
    store.active() &&
    !document.hidden &&
    nav.current() === 'settings' &&
    store.get().settings === settings &&
    origin === (service ? bookmarkOrigin(service) : hindsightOrigin()) &&
    !controller.playbackSignal?.aborted
  function clear() {
    life.abort()
    draft.current = { bank: '', apiKey: '' }
  }
  function lock() {
    clear()
    close()
  }
  useLayoutEffect(() => {
    const page = anchor.current?.closest('.ion-page')
    const host = controller.playbackSignal
    const off = nav.subscribe(lock)
    page?.addEventListener('ionViewWillLeave', lock)
    host?.addEventListener('abort', lock)
    window.addEventListener('pagehide', lock)
    document.addEventListener('visibilitychange', lock)
    if (!active()) lock()
    return () => {
      clear()
      off()
      page?.removeEventListener('ionViewWillLeave', lock)
      host?.removeEventListener('abort', lock)
      window.removeEventListener('pagehide', lock)
      document.removeEventListener('visibilitychange', lock)
    }
  }, [life])
  async function update(remove: boolean) {
    if (running.current || !active() || (!remove && settings.privateMode)) return
    running.current = true
    wait(true)
    report('')
    try {
      const bookmark =
        service && !remove
          ? bookmarkRecord.safeParse({ service, origin, apiKey: draft.current.apiKey, revision: crypto.randomUUID() })
              .data
          : null
      if (service && !remove && (!bookmark || !validBookmarkConnection(bookmark, settings)))
        return report('接続先と専用のキーを確認してください。')
      const next =
        service || remove
          ? null
          : hindsightRecord.safeParse({ ...draft.current, origin, revision: crypto.randomUUID() }).data
      if (next === undefined || (next && !validDestination(next, settings)))
        return report('バンク名とHindsight専用のAPIキーを確認してください。')
      if (
        !(await overlays.confirm({
          signal,
          header: !remove ? '接続設定を保存しますか' : '接続設定を削除しますか',
          message: service
            ? remove
              ? names[service] + 'の接続設定をこの端末から削除します。'
              : names[service] + ' の ' + origin + ' 用のキーをこの端末に保存します。通信は行いません。'
            : next
              ? next.origin +
                ' のバンク「' +
                next.bank +
                '」用のキーをこの端末に保存します。接続確認や会話の送信は行いません。以前の自動送信の許可は無効になります。'
              : 'この端末から専用キーと接続設定を削除します。Hindsightに送信済みの内容は残ります。',
          confirm: !remove ? '保存' : '削除',
          destructive: remove,
        })) ||
        !active()
      )
        return
      await store.update((current) => {
        if (!active() || current !== settings) throw Error()
        if (service) return { ...current, bookmarks: { ...current.bookmarks, [service]: bookmark } }
        return { ...current, hindsight: next }
      })
      lock()
    } catch {
      if (active()) report('接続設定を更新できませんでした。')
    } finally {
      running.current = false
      if (active()) wait(false)
    }
  }
  return (
    <div ref={anchor}>
      {origin && !settings.privateMode && (
        <>
          {!service && (
            <>
              <Hint>
                バンク名は半角英数字と「_」「-」で31文字まで、またはUUID形式です。キーはこのバンクへの書き込み専用のものを用意してください。
              </Hint>
              <ion-item>
                <ion-input
                  label="バンク名"
                  labelPlacement="stacked"
                  disabled={busy}
                  autocomplete="off"
                  autocapitalize="off"
                  autocorrect="off"
                  spellcheck={false}
                  onionInput={(e: Event) => {
                    if (active() && !running.current) draft.current.bank = evValue(e).trim()
                  }}
                />
              </ion-item>
            </>
          )}
          <ion-item>
            <ion-input
              label={
                service
                  ? service === 'raindrop'
                    ? 'Raindropのテストトークン'
                    : 'KarakeepのAPIキー'
                  : 'Hindsight専用APIキー'
              }
              type="password"
              labelPlacement="stacked"
              disabled={busy}
              autocomplete="off"
              autocapitalize="off"
              autocorrect="off"
              spellcheck={false}
              onionInput={(e: Event) => {
                if (active() && !running.current) draft.current.apiKey = evValue(e).trim()
              }}
            />
          </ion-item>
          <ion-button disabled={busy} onClick={() => void update(false)}>
            接続設定を保存
          </ion-button>
        </>
      )}
      {(service ? settings.bookmarks[service] : settings.hindsight) && (
        <ion-button disabled={busy} color="danger" fill="clear" onClick={() => void update(true)}>
          接続設定を削除
        </ion-button>
      )}
      <ion-button fill="clear" onClick={lock}>
        閉じる
      </ion-button>
      {error && <Hint>{error}</Hint>}
    </div>
  )
}
