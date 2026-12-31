import { useSyncExternalStore } from 'preact/compat'
import { useLayoutEffect, useState } from 'preact/hooks'
import { type Agenda, lensLead, phoneLead, type Snapshot } from '../agenda'
import { uniqueAttendee } from '../calendar'
import type { Chat } from '../chesly-messages'
import { continueOffer, nextMeeting, possiblePeers } from './chesly-offer'
import { Hint } from './common'
import { useEnv } from './env'

export function matches(snapshot: Snapshot, rows: Chat[], now: number) {
  const event = nextMeeting(snapshot, now, lensLead)
  if (!event) return
  const candidates = possiblePeers(rows, now).filter((c) => uniqueAttendee(event, c.name!))
  return { event, candidates }
}

type Props = { close: () => void; agenda: Agenda; rows: Chat[]; active: () => boolean; open: (chat: Chat) => void }
export function MeetingMatches({ agenda, rows, active, open, close }: Props) {
  const env = useEnv()
  const [life] = useState(() => new AbortController())
  useLayoutEffect(() => () => life.abort(), [life])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const snapshot = useSyncExternalStore(agenda.subscribe, agenda.snapshot)
  const target = nextMeeting(snapshot, Date.now(), phoneLead)
  const result = matches(snapshot, rows, Date.now())
  const current = () => (active() ? matches(agenda.snapshot(), rows, Date.now()) : undefined)
  useLayoutEffect(
    () =>
      agenda.suggest((event) => {
        const latest = current()
        return latest?.event === event && !!latest.candidates.length
      }),
    [agenda, rows],
  )
  return (
    <>
      <Hint>
        10分以内に始まる次の予定と表示名が一致した個人チャットです。同名の別人の可能性があります。チャットIDを確認できない場合は開かないでください。本文の取得後、要約する内容を選べます。
      </Hint>
      {target && (
        <>
          <Hint>
            一覧を閉じても次の予定の開始まで（最大3時間）、個人チャット名を一時的に端末内に残し、開始10分前から案内できます。再取得はしません。ホーム・今日で解除できます。アプリを隠すと終了します。
          </Hint>
          <ion-button
            expand="block"
            fill="outline"
            disabled={busy}
            onClick={async () => {
              if (!active() || busy) return
              setBusy(true)
              try {
                if (
                  (await env.store.verifyChesly(env.store.get().settings, null)) &&
                  !life.signal.aborted &&
                  active() &&
                  target === nextMeeting(agenda.snapshot(), Date.now(), phoneLead) &&
                  continueOffer(env, agenda, rows, snapshot)
                ) {
                  close()
                  env.overlays.toast('次の予定まで照合します。ホーム・今日で解除できます。')
                  return
                }
              } catch {}
              setBusy(false)
              setError(true)
            }}
          >
            次の予定まで照合を続けて一覧を閉じる
          </ion-button>
        </>
      )}
      {error && <Hint>照合を継続できません。予定・個人チャット・設定を確認してください。</Hint>}
      {!result?.candidates.length && <Hint>現在、照合できる候補はありません。</Hint>}
      {result?.candidates.map((chat) => (
        <ion-item key={chat.id}>
          <ion-label class="ion-text-wrap">
            {chat.name}
            <p>チャットID　{chat.id}</p>
            <ion-button
              expand="block"
              onClick={() => {
                const latest = current()
                if (!busy && latest?.event === result.event && latest.candidates.includes(chat)) open(chat)
              }}
            >
              相手を確認して本文を取得
            </ion-button>
          </ion-label>
        </ion-item>
      ))}
    </>
  )
}
