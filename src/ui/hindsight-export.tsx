import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { Settings } from '../config'
import type { SessionRow } from '../db'
import { validDestination } from '../hindsight'
import { deliverPreview, type HindsightPreview, previewSpeech } from '../hindsight-send'
import { Hint } from './common'
import { useData, useEnv } from './env'

export const outcome = {
  pending:
    '前回の送信結果が分かりません。端末の時刻とHindsight側の状態を確認し、送信から30秒以上経ってからやり直してください。',
  accepted: '受付済みです。保存処理の完了は確認できません。',
  access: '接続先のキーと書き込み権限を確認してください。',
  busy: '利用上限に達しました。自動再送はしません。',
  changed: 'データや設定が変わったため送信していません。もう一度確認してください。',
  invalid: '送信内容や接続設定を確認してください。送信していません。',
  cancelled: '送信を中止しました。',
  unknown: '届いたか分かりません。再送前にHindsight側を確認してください。',
}
export function HindsightExport({ session }: { session: SessionRow }) {
  const { settings } = useData()
  const [opened, set] = useState<Settings>()
  const connection = settings.hindsight
  const status = session.hindsight
    ? '前回の送信：' + outcome[session.hindsight.state]
    : session.hindsightSkipped
      ? '自動送信を見送りました。'
      : ''
  if (
    !connection ||
    settings.privateMode ||
    session.imported ||
    session.endedAt === null ||
    !validDestination(connection, settings)
  )
    return status ? <Hint>Hindsight　{status}</Hint> : null
  return (
    <>
      <Hint>Hindsightへ書き込みます。{opened !== settings && status}</Hint>
      {opened === settings ? (
        <Review key={session.id} settings={settings} id={session.id} close={() => set(undefined)} />
      ) : (
        <ion-button fill="outline" onClick={() => set(settings)}>
          Hindsightへの送信内容を確認
        </ion-button>
      )}
    </>
  )
}
function Review({ settings, id, close }: { settings: Settings; id: string; close: () => void }) {
  const { store, nav, stackTab, overlays, controller } = useEnv()
  const [life] = useState(() => new AbortController())
  const signal = life.signal
  const [data, show] = useState<HindsightPreview>()
  const [message, say] = useState('送信内容を確認しています…')
  const [busy, wait] = useState(false)
  const sending = useRef(false)
  const anchor = useRef<HTMLDivElement>(null)
  const active = () =>
    !signal.aborted &&
    !document.hidden &&
    store.active() &&
    store.get().settings === settings &&
    nav.current() === stackTab &&
    !controller.playbackSignal?.aborted
  const owner = { active, settings, signal, verify: async () => store.verifyHindsight(settings) }
  function lock() {
    life.abort()
    close()
  }
  useLayoutEffect(() => {
    const page = anchor.current?.closest('.ion-page')
    const host = controller.playbackSignal
    const off = nav.subscribe(lock)
    host?.addEventListener('abort', lock)
    page?.addEventListener('ionViewWillLeave', lock)
    window.addEventListener('pagehide', lock)
    document.addEventListener('visibilitychange', lock)
    if (!active()) lock()
    else
      void previewSpeech(store.db, id, owner)
        .then((next) => {
          if (!active()) return
          show(next)
          say(next ? '' : '送信できません。保存するモード、発言の有無、認証情報の混入や長さを確認してください。')
        })
        .catch(() => {
          if (active()) say('会話を読み込めませんでした。')
        })
    return () => {
      life.abort()
      off()
      host?.removeEventListener('abort', lock)
      page?.removeEventListener('ionViewWillLeave', lock)
      window.removeEventListener('pagehide', lock)
      document.removeEventListener('visibilitychange', lock)
    }
  }, [life])
  const connection = settings.hindsight!
  const warning =
    data?.previous?.revision === connection.revision
      ? '同じ文書を置き換えます。前回の受付状況を確認してください。'
      : '新しい文書を作ります。設定変更や復元の前に送った内容が別に残っている場合があります。'
  async function send() {
    if (!active() || !data || sending.current) return
    sending.current = true
    wait(true)
    try {
      const confirmed = await overlays.confirm({
        signal,
        header: 'Hindsightに送信しますか',
        message:
          connection.origin +
          ' のバンク「' +
          connection.bank +
          '」にマイクの発言' +
          data.count +
          '件を送ります。' +
          warning +
          '料金がかかる場合があります。端末で削除しても送信済みの内容は残ります。',
        confirm: '送信する',
      })
      if (!confirmed || !active()) return
      show(undefined)
      say('送信しています。中止しても届く場合があります。')
      const result = await deliverPreview(store.db, data, owner)
      if (active()) say(outcome[result])
    } catch {
      if (active()) {
        show(undefined)
        say(outcome.unknown)
      }
    } finally {
      sending.current = false
      if (active()) wait(false)
    }
  }
  return (
    <div ref={anchor}>
      {data?.previous && <Hint>前回の送信：{outcome[data.previous.state]}</Hint>}
      {message && <Hint>{message}</Hint>}
      {data && (
        <>
          <Hint>
            <span style={{ overflowWrap: 'anywhere' }}>
              {connection.origin} ／ {connection.bank}
            </span>{' '}
            に送るマイクの発言{data.count}件です。訂正を反映しています。タブ音声、予定の情報や話者ラベルは加えません。
            {data.incomplete && '記録に抜けがあります。'}
            {warning}
          </Hint>
          <ion-item>
            <ion-label class="ion-text-wrap" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              {data.content}
            </ion-label>
          </ion-item>
          <ion-button disabled={busy} onClick={() => void send()}>
            送信の確認へ
          </ion-button>
        </>
      )}
      <ion-button fill="clear" onClick={lock}>
        {busy ? '中止して閉じる' : '閉じる'}
      </ion-button>
    </div>
  )
}
