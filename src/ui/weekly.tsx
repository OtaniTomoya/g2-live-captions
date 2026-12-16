import { localDay, type MinuteRow } from '../db'
import { weekDates } from '../folder-overview'
import { compareTasks, type TaskRow } from '../tasks'
import { Hint } from './common'
import { useEnv } from './env'
import { OverviewPage } from './folder-overview'
import { fmtDateTime } from './format'
import { useRecords } from './people'
import { SessionDetailPage } from './sessions'
import { ActionControls, useToday } from './tasks'

export function WeeklyReview() {
  const day = useToday()
  const { nav } = useEnv()
  return (
    <OverviewPage key={day} scope={{ day }} open={(id, focus) => nav.push(<SessionDetailPage id={id} focus={focus} />)}>
      <WeeklyActions day={day} />
    </OverviewPage>
  )
}

function WeeklyActions({ day }: { day: string }) {
  const {
    store: { db },
    nav,
  } = useEnv()
  const { value, notice } = useRecords(() =>
    db.transaction('r', [db.sessions, db.minutes, db.tasks, db.deletion], async () => {
      if (await db.deletion.get('all')) return null
      const tasks = await db.tasks.toArray()
      const linked = new Set(tasks.map((t) => t.minuteId))
      const { start, end } = weekDates(day)
      const rows = (await db.sessions.where('startedAt').between(start, end).reverse().toArray()).filter(
        (s) => s.endedAt !== null,
      )
      const sessions = new Map(rows.map((s) => [s.id, s]))
      const minutes = await db.minutes
        .where('sessionId')
        .anyOf([...sessions.keys()])
        .toArray()
      const open = tasks.filter((t) => t.status === 'open').sort(compareTasks)
      return {
        sessions,
        late: open.filter((t) => t.due && t.due < day),
        pending: open.filter((t) => !t.due || t.due >= day),
        topics: minutes.filter((m) => m.kind === 'topic'),
        suggestions: minutes.filter((m) => m.kind === 'todo' && !linked.has(m.id) && (m.status ?? 'open') === 'open'),
      }
    }),
  )
  function tasks(title: string, items: TaskRow[], id: string) {
    return (
      <ion-list inset={true} data-testid={id}>
        <ion-list-header>
          {title}（{items.length}）
        </ion-list-header>
        {items.map((t) => (
          <ion-item key={t.id}>
            <ion-label class="ion-text-wrap" style={{ overflowWrap: 'anywhere' }}>
              <h2>{t.title}</h2>
              <p>
                {t.urgent ? '急ぎ　' : ''}
                {t.due ?? '期限なし'}　{t.category}
              </p>
              <ActionControls task={t} />
            </ion-label>
          </ion-item>
        ))}
      </ion-list>
    )
  }
  function minutes(title: string, items: MinuteRow[]) {
    if (!items.length) return null
    return (
      <ion-list inset={true}>
        <ion-list-header>
          {title}（{items.length}）
        </ion-list-header>
        {items.map((m) => {
          const row = value?.sessions.get(m.sessionId)
          return (
            row && (
              <ion-item key={m.id}>
                <ion-label class="ion-text-wrap" style={{ overflowWrap: 'anywhere' }}>
                  <h2>{m.text}</h2>
                  <p>
                    {fmtDateTime(row.startedAt)}　{row.title || row.modeName}
                  </p>
                  <ion-button size="small" fill="clear" onClick={() => nav.push(<SessionDetailPage id={row.id} />)}>
                    会話を開く
                  </ion-button>
                  {m.kind === 'todo' && <ActionControls minute={m} />}
                </ion-label>
              </ion-item>
            )
          )
        })}
      </ion-list>
    )
  }
  return (
    <>
      <Hint>
        {localDay(weekDates(day).start)} 〜 {day}{' '}
        に開始した保存済みの会話を振り返ります。やることは以前からの持ち越しも含みます。
      </Hint>
      {notice}
      {value && (
        <>
          {tasks('期限を過ぎたやること', value.late, 'weekly-overdue')}
          {tasks('その他の未完了', value.pending, 'weekly-open')}
          {minutes('議事録の候補（未追加）', value.suggestions)}
          {minutes('議事録に残った話題', value.topics)}
        </>
      )}
    </>
  )
}
