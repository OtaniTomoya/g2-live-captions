import { liveQuery } from 'dexie'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { type DashboardPermission, readDashboard } from '../dashboard-permission'
import { dashboardOrigin } from '../providers'
import { evChecked, Hint, Page, WarnCard } from './common'
import { useData, useEnv } from './env'

export function DashboardSettings() {
  const { store, nav, overlays, controller, agenda } = useEnv()
  const { settings } = useData()
  const origin = dashboardOrigin()
  const [tasks, selectTasks] = useState(false)
  const [recap, selectRecap] = useState(false)
  const [calendar, selectCalendar] = useState<string>()
  const event = agenda && calendar && calendar === agenda.generation ? { generation: calendar, agenda } : undefined
  const [busy, wait] = useState(false)
  const [reload, retry] = useState(0)
  const [status, set] = useState<{ value?: DashboardPermission | undefined } | 'error'>()
  const pending = useRef<AbortController | undefined>(undefined)
  const page = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    set(undefined)
    const cancel = () => pending.current?.abort()
    const stop = nav.subscribe(cancel)
    const el = page.current?.closest('.ion-page')
    el?.addEventListener('ionViewWillLeave', cancel)
    document.addEventListener('visibilitychange', cancel)
    window.addEventListener('pagehide', cancel)
    const sub = liveQuery(() => readDashboard(store.db)).subscribe({
      next: (value) => set({ value }),
      error: () => set('error'),
    })
    return () => {
      cancel()
      stop()
      sub.unsubscribe()
      el?.removeEventListener('ionViewWillLeave', cancel)
      document.removeEventListener('visibilitychange', cancel)
      window.removeEventListener('pagehide', cancel)
    }
  }, [store, nav, controller, reload])
  const value = status && status !== 'error' ? status.value : undefined
  const enabled = value?.state === 'active'
  const ready = origin && store.dashboardAvailable() && !settings.privateMode
  const labels = (t: boolean, r: boolean, c?: string) =>
    [c ? '次の予定の時刻' : '', t ? 'やること' : '', r ? '要約' : ''].filter(Boolean).join('・')
  async function change(enable: boolean | 'refresh') {
    if (!status || status === 'error' || pending.current || !origin) return
    const life = new AbortController()
    pending.current = life
    const session = controller.playbackSignal
    session?.addEventListener('abort', () => life.abort(), { signal: life.signal })
    const foreground = () =>
      session === controller.playbackSignal &&
      !session?.aborted &&
      !document.hidden &&
      store.active() &&
      store.get().settings === settings &&
      origin === dashboardOrigin()
    const current = () => foreground() && !life.signal.aborted && nav.current() === 'settings'
    wait(true)
    try {
      if (!current()) return
      if (enable === 'refresh') {
        if (!ready || value?.state !== 'active') return
        await store.refreshDashboard(value.generation, foreground, agenda)
      } else if (enable) {
        if (!ready || (!tasks && !recap && !event) || (value && value.state !== 'off')) return
        const ok = await overlays.confirm({
          header: 'ダッシュボードに表示しますか？',
          message:
            labels(tasks, recap, event?.generation) +
            'を端末内に保存し、以後の変更も反映します。' +
            (event ? '予定は開始時刻と表示作成日時のみです。アプリ停止中は翌日も前回表示が残る場合があります。' : '') +
            '専用サーバー（' +
            origin +
            '）には形式番号が送られ、接続元IP・アプリの版・通信時刻が分かります。通信できない場合や解除後も、グラスに前回の表示が残ることがあります。テスト用データで本文が送信されないことを確認してから許可してください。',
          confirm: '確認して許可',
          signal: life.signal,
        })
        if (!ok || !current()) return
        await store.enableDashboard(value?.generation, origin, tasks, recap, current, event)
      } else if (value && value.state !== 'off') await store.disableDashboard(value.generation, value.state)
      if (current())
        overlays.toast(
          enable === 'refresh'
            ? '端末の表示内容を更新しました'
            : enable
              ? '表示を許可しました'
              : '解除しました。Evenアプリでカードを外してください。',
          'success',
        )
    } catch {
      if (foreground())
        overlays.toast(
          '操作を確認できません。Evenアプリでカードを外し、表示状態を確認して再試行してください。',
          'danger',
        )
    } finally {
      life.abort()
      pending.current = undefined
      wait(false)
    }
  }
  return (
    <Page
      title="ダッシュボード"
      back
      contentRef={(el) => {
        page.current = el
      }}
    >
      <ion-list inset={true}>
        <ion-item>
          <ion-label>表示の許可</ion-label>
          <ion-note slot="end">
            {!status
              ? '確認中'
              : status === 'error'
                ? '確認失敗'
                : enabled
                  ? 'オン'
                  : value?.state === 'pending'
                    ? '消去待ち'
                    : 'オフ'}
          </ion-note>
        </ion-item>
        {status === 'error' ? (
          <ion-button fill="clear" expand="block" onClick={() => retry((n) => n + 1)}>
            再試行
          </ion-button>
        ) : enabled || value?.state === 'pending' ? (
          <>
            {value?.state === 'active' && (
              <ion-item>
                <ion-label>{labels(value.tasks, value.recap, value.calendar)}</ion-label>
              </ion-item>
            )}
            {enabled && (
              <ion-button expand="block" fill="clear" disabled={busy || !ready} onClick={() => void change('refresh')}>
                今すぐ更新
              </ion-button>
            )}
            <ion-button expand="block" color="danger" fill="clear" disabled={busy} onClick={() => void change(false)}>
              {enabled ? '解除して端末の表示内容を消去' : '消去を再試行'}
            </ion-button>
          </>
        ) : (
          <>
            <ion-item>
              <ion-toggle
                disabled={!ready || busy}
                checked={tasks}
                onionChange={(e: Event) => selectTasks(evChecked(e))}
              >
                やること
              </ion-toggle>
            </ion-item>
            <ion-item>
              <ion-toggle
                disabled={!ready || busy}
                checked={recap}
                onionChange={(e: Event) => selectRecap(evChecked(e))}
              >
                要約
              </ion-toggle>
            </ion-item>
            <ion-item>
              <ion-toggle
                disabled={!ready || busy || !agenda?.generation}
                checked={!!event}
                onionChange={(e: Event) => selectCalendar(evChecked(e) ? agenda?.generation : undefined)}
              >
                次の予定の時刻
              </ion-toggle>
            </ion-item>
            <Hint>
              カレンダー接続時のみ。当日の次の開始時刻と表示作成日時を端末に保存します。予定名は含めません。アプリ停止中は表示が残るため、復帰時に更新します。
            </Hint>
            <ion-button
              expand="block"
              fill="clear"
              disabled={!status || !ready || busy || (!tasks && !recap && !event)}
              onClick={() => void change(true)}
            >
              表示内容を確認して許可
            </ion-button>
          </>
        )}
      </ion-list>
      {!ready && (
        <WarnCard>
          {settings.privateMode
            ? 'プライベートモード中は表示を許可できません。'
            : 'この環境では新たに表示を許可できません。'}
        </WarnCard>
      )}
      <Hint>
        未完了の件数と先頭2件の件名・期限、最新の保存済み要約の冒頭から、選んだ項目を表示します。変更するには一度解除してください。
      </Hint>
      <Hint>
        許可後、Evenアプリのダッシュボードにカードを追加します。表示の日時を確認してください。古い内容が残ったときはカードを外してください。
      </Hint>
    </Page>
  )
}
