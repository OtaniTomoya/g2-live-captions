import { useSyncExternalStore } from 'preact/compat'
import { useLayoutEffect } from 'preact/hooks'
import { type Agenda, lensLead, type Snapshot, upcoming } from '../agenda'
import { uniqueAttendee } from '../calendar'
import { type Chat, intactLabel } from '../chesly-messages'
import { Hint } from './common'

export function matches(snapshot: Snapshot, rows: Chat[], now: number) {
  const event = upcoming(snapshot, now, lensLead)
  if (!event || snapshot.now > now || snapshot.events.some((e) => e !== event && !e.allDay && e.start === event.start))
    return
  const candidates = rows.filter(
    (c) =>
      c.type === 'dm' &&
      c.name &&
      intactLabel(c) &&
      c.last_message_at &&
      Date.parse(c.last_message_at) <= now &&
      rows.filter((other) => other.name?.normalize('NFC') === c.name?.normalize('NFC')).length === 1 &&
      uniqueAttendee(event, c.name),
  )
  return { event, candidates }
}

type Props = { agenda: Agenda; rows: Chat[]; active: () => boolean; open: (chat: Chat) => void }
export function MeetingMatches({ agenda, rows, active, open }: Props) {
  const snapshot = useSyncExternalStore(agenda.subscribe, agenda.snapshot)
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
                if (latest?.event === result.event && latest.candidates.includes(chat)) open(chat)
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
