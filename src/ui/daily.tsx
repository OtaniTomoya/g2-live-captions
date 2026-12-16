import { useSyncExternalStore } from 'preact/compat'
import { useLayoutEffect, useState } from 'preact/hooks'
import type { Snapshot } from '../agenda'
import { dayClock, remainingDay } from '../daily'
import type { TaskRow } from '../tasks'
import { evValue } from './common'
import { useEnv } from './env'

const off: Snapshot = { phase: 'off', events: [], now: 0 }
const empty = () => off
const noop = () => () => {}
const topics = {
  gaps: '空き時間は？',
  clashes: '重なる時間は？',
  events: '残りの予定は？',
  urgent: '急ぎは？',
  due: '今日が期限のものは？',
  late: '期限を過ぎたものは？',
}
type Topic = keyof typeof topics
type Rows = TaskRow[] | null | undefined

export function DailyBrief({ items, today, home = false }: { items: Rows; today: string; home?: boolean }) {
  const { agenda, store } = useEnv()
  const snapshot = useSyncExternalStore(agenda?.subscribe ?? noop, agenda?.snapshot ?? empty)
  const [, refresh] = useState(0)
  const [failed, setFailed] = useState(false)
  const [hidden, hide] = useState(home)
  useLayoutEffect(() => {
    if (!home) return
    let active = true
    void store.db.briefPreferences.get('home').then(
      (row) => {
        if (active) hide(row?.day === today)
      },
      () => {
        if (active) {
          hide(false)
          setFailed(true)
        }
      },
    )
    return () => {
      active = false
    }
  }, [home, store, today])
  async function dismiss() {
    const db = store.db
    try {
      await db.transaction('rw', db.briefPreferences, db.deletion, async () => {
        if (!store.active() || (await db.deletion.get('all'))) throw new Error()
        await db.briefPreferences.put({ id: 'home', day: today })
      })
      hide(true)
    } catch {
      setFailed(true)
    }
  }
  if (hidden) return null
  const now = Date.now()
  const clock = dayClock(now)
  const day = snapshot.phase === 'ready' ? remainingDay(snapshot.events, now) : null
  const open = items?.filter((t) => t.status === 'open')
  const tasks = {
    urgent: open?.filter((t) => t.urgent),
    due: open?.filter((t) => t.due === today),
    late: open?.filter((t) => t.due && t.due < today),
  }
  const choices: Topic[] = []
  if (day) choices.push('gaps', 'clashes', 'events')
  if (open) choices.push('urgent', 'due', 'late')
  return (
    <ion-list inset={true} data-testid={home ? 'brief-home' : 'brief-today'}>
      <ion-list-header>今日の見通し</ion-list-header>
      <div class="ion-padding">
        <p>{clock(now)}現在</p>
        {day ? (
          <p>
            残りの予定　時間指定 {day.timed}件・終日 {day.allDay}件・重複 {day.clashes.length}区間
          </p>
        ) : (
          <p>
            {snapshot.phase === 'off'
              ? 'カレンダー未連携'
              : snapshot.phase === 'loading'
                ? '予定を読み込んでいます…'
                : '予定を確認できません。今日の予定欄をご確認ください。'}
          </p>
        )}
        {items ? (
          <p>
            未完了　今日期限 {tasks.due?.length}件・期限超過 {tasks.late?.length}件・急ぎ（全期間）{' '}
            {tasks.urgent?.length}件
          </p>
        ) : (
          <p>{items === null ? 'やることを確認できません。' : 'やることを読み込んでいます…'}</p>
        )}
        {home ? (
          <>
            <ion-button fill="clear" data-testid="brief-dismiss" onClick={dismiss}>
              今日は閉じる
            </ion-button>
            {failed && <p role="alert">閉じた日付を読み書きできません。もう一度お試しください。</p>}
          </>
        ) : (
          <Questions refresh={() => refresh((n) => n + 1)} choices={choices} day={day} clock={clock} tasks={tasks} />
        )}
      </div>
    </ion-list>
  )
}

function Questions({
  refresh,
  choices,
  day,
  clock,
  tasks,
}: {
  refresh: () => void
  choices: Topic[]
  day: ReturnType<typeof remainingDay> | null
  clock: ReturnType<typeof dayClock>
  tasks: Record<'urgent' | 'due' | 'late', Rows>
}) {
  const [topic, choose] = useState<Topic>()
  const [title, filter] = useState('')
  const [minutes, setMinutes] = useState('')
  const [limit, more] = useState(20)
  useLayoutEffect(() => {
    if (topic && !choices.includes(topic)) {
      choose(undefined)
      filter('')
      setMinutes('')
    }
  }, [topic, choices])
  const intervals = topic === 'gaps' || topic === 'clashes'
  const valid = !minutes || /^\d{1,4}$/.test(minutes)
  const match = (s: string) => s.normalize('NFKC').toLowerCase().includes(title.trim().normalize('NFKC').toLowerCase())
  const rows = !topic
    ? []
    : intervals
      ? (day?.[topic] ?? [])
          .filter((s) => topic === 'clashes' || s.end - s.start >= Number(minutes) * 60000)
          .map((s) => clock(s.start) + '〜' + clock(s.end))
      : topic === 'events'
        ? (day?.remaining ?? [])
            .filter((e) => match(e.summary || '件名なし'))
            .map(
              (e) =>
                (e.allDay ? '終日' : e.start <= Date.now() ? '進行中' : clock(e.start)) +
                '　' +
                (e.summary || '件名なし'),
            )
        : (tasks[topic] ?? [])
            .filter((t) => match(t.title))
            .map((t) => [t.title, t.due ?? '期限なし', t.category, t.urgent ? '急ぎ' : ''].filter(Boolean).join('　'))
  return (
    <>
      {choices.map((q) => (
        <ion-button
          key={q}
          size="small"
          fill={topic === q ? 'solid' : 'outline'}
          data-testid={'brief-' + q}
          onClick={() => {
            refresh()
            choose(q)
            filter('')
            setMinutes('')
            more(20)
          }}
        >
          {topics[q]}
        </ion-button>
      ))}
      {topic && (
        <div style={{ overflowWrap: 'anywhere' }}>
          {intervals ? (
            <>
              <p>メインカレンダーの時間指定の予定だけで計算します。終日予定は含みません。</p>
              {topic === 'gaps' && (
                <ion-input
                  label="空き時間の下限（分）"
                  labelPlacement="stacked"
                  inputmode="numeric"
                  maxlength={4}
                  value={minutes}
                  data-testid="brief-minutes"
                  onionInput={(e: Event) => {
                    refresh()
                    setMinutes(evValue(e).normalize('NFKC'))
                    more(20)
                  }}
                />
              )}
            </>
          ) : (
            <ion-input
              label="タイトルで絞り込む"
              labelPlacement="stacked"
              value={title}
              maxlength={100}
              data-testid="brief-title"
              onionInput={(e: Event) => {
                refresh()
                filter(evValue(e))
                more(20)
              }}
            />
          )}
          <p role="status">{valid ? '該当 ' + rows.length + '件' : '4桁以内の整数を入力してください。'}</p>
          {valid && rows.slice(0, limit).map((row) => <p>{row}</p>)}
          {valid && rows.length > limit && (
            <ion-button
              fill="clear"
              onClick={() => {
                refresh()
                more(limit + 20)
              }}
            >
              続きを表示
            </ion-button>
          )}
          <ion-button fill="clear" onClick={() => choose(undefined)}>
            回答を閉じる
          </ion-button>
        </div>
      )}
    </>
  )
}
