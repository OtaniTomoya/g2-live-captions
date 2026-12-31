import { useSyncExternalStore } from 'preact/compat'
import { useState } from 'preact/hooks'
import { type Agenda, phoneLead, upcoming } from '../agenda'
import type { CalendarEvent } from '../calendar'
import { localDay, nextMidnight } from '../db'
import { cancelOffer, continuing } from './chesly-offer'

function labels(now: number) {
  const date = new Intl.DateTimeFormat('ja-JP', { month: 'numeric', day: 'numeric', weekday: 'short' })
  const time = new Intl.DateTimeFormat('ja-JP', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  const offset = new Intl.DateTimeFormat('ja-JP', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'shortOffset',
  })
  const today = localDay(now)
  const tomorrow = localDay(nextMidnight(now))
  const day = (at: number) => (localDay(at) === today ? '今日' : localDay(at) === tomorrow ? '明日' : date.format(at))
  return ({ start, end, allDay }: CalendarEvent) => {
    const last = allDay ? end - 1 : end
    const same = localDay(start) === localDay(last)
    if (allDay) return day(start) + (same ? '' : '〜' + day(last)) + '　終日'
    const clock = new Date(start).getTimezoneOffset() === new Date(end).getTimezoneOffset() ? time : offset
    return day(start) + ' ' + clock.format(start) + '〜' + (same ? '' : day(last) + ' ') + clock.format(end)
  }
}
const messages = {
  loading: '予定を読み込んでいます…',
  renewal: '連携を更新できません。通信環境を確認して更新し、解決しない場合は設定で再連携してください。',
  permission: 'カレンダーの認証に失敗しました。接続を確認し、必要なら設定で連携を解除して再連携してください。',
  storage:
    '連携情報を確認できません。アプリを開き直してください。解除に失敗した場合はGoogleアカウントで許可を取り消してください。',
  network: '予定を取得できませんでした。通信環境を確認して更新してください。',
  stopped: '予定の読み込みを停止しました。更新してください。',
}
export function MeetingBrief({ agenda }: { agenda: Agenda }) {
  const snapshot = useSyncExternalStore(agenda.subscribe, agenda.snapshot)
  const now = Date.now()
  const tracking = useSyncExternalStore(agenda.subscribe, () => continuing(agenda))
  const event = upcoming(snapshot, now, phoneLead)
  if (!event) return null
  const overlaps = snapshot.events.filter(
    (e) => !e.allDay && e !== event && e.start < event.end && event.start < e.end,
  ).length
  return (
    <ion-list inset={true} data-testid="meeting-brief">
      <ion-list-header>まもなく始まる予定</ion-list-header>
      {tracking && (
        <ion-item>
          <ion-label class="ion-text-wrap">
            {agenda.hasSuggestion(event)
              ? '会議前の要約候補があります。AIとチャットから受信箱を開き、同じ一覧で再度照合してください。'
              : '受信箱の照合が有効です。開始10分前から候補があれば案内します。'}
            <ion-button expand="block" fill="outline" onClick={() => cancelOffer(agenda)}>
              受信箱の照合を解除
            </ion-button>
          </ion-label>
        </ion-item>
      )}
      <ion-item>
        <ion-label class="ion-text-wrap" style={{ overflowWrap: 'anywhere' }}>
          <p>{labels(now)(event)}</p>
          <h2>{event.summary || '件名なし'}</h2>
          {event.location && <p>{event.location}</p>}
          {event.attendeeCount > 0 && <p>参加者 {event.attendeeCount}人</p>}
          {overlaps > 0 && <p>時間が重なる予定 {overlaps}件</p>}
        </ion-label>
      </ion-item>
    </ion-list>
  )
}
export function TodayAgenda({ agenda }: { agenda: Agenda }) {
  const { phase, events, now } = useSyncExternalStore(agenda.subscribe, agenda.snapshot)
  const [limit, more] = useState(25)
  if (phase === 'off') return null
  const when = labels(now)
  const next = events.find((e) => e.end > now)
  function row(e: CalendarEvent) {
    return (
      <ion-label class="ion-text-wrap" style={{ overflowWrap: 'anywhere' }}>
        <p>{when(e)}</p>
        <h2>{e.summary || '件名なし'}</h2>
        {e.location && <p>{e.location}</p>}
        {e.attendeeCount > 0 && <p>参加者 {e.attendeeCount}人</p>}
      </ion-label>
    )
  }
  return (
    <ion-list inset={true} data-testid="agenda">
      <ion-list-header>
        <ion-label>予定</ion-label>
        <ion-button fill="clear" disabled={phase === 'loading'} onClick={agenda.refresh} data-testid="agenda-refresh">
          更新
        </ion-button>
      </ion-list-header>
      {phase !== 'ready' ? (
        <ion-item>
          <ion-label class="ion-text-wrap" role="status">
            {messages[phase]}
          </ion-label>
        </ion-item>
      ) : (
        <>
          {next ? (
            <ion-item data-testid="agenda-next">
              <ion-note slot="start">{next.start <= now ? '開催中' : '次の予定'}</ion-note>
              {row(next)}
            </ion-item>
          ) : (
            <ion-item>
              <ion-label class="ion-text-wrap">向こう15日間にこれからの予定はありません。</ion-label>
            </ion-item>
          )}
          {!!events.length && (
            <ion-accordion-group>
              <ion-accordion value="agenda">
                <ion-item slot="header">
                  <ion-label>今日から15日間（{events.length}件）</ion-label>
                </ion-item>
                <div slot="content">
                  {events.slice(0, limit).map((e, i) => (
                    <ion-item key={i}>{row(e)}</ion-item>
                  ))}
                  {limit < events.length && (
                    <ion-button fill="clear" onClick={() => more(limit + 25)}>
                      続きを表示
                    </ion-button>
                  )}
                </div>
              </ion-accordion>
            </ion-accordion-group>
          )}
        </>
      )}
    </ion-list>
  )
}
