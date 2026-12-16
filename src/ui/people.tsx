import { liveQuery } from 'dexie'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { changePerson, type Member, personDetails, readDirectory } from '../people'
import { reconcile } from '../retention'
import { evValue, Hint, Page, WarnCard } from './common'
import { useEnv } from './env'
import { fmtTime } from './format'
import { useWrite } from './tasks'

type Open = { open: (id: string) => void }
const date = (at: number) => new Date(at).toLocaleString('ja-JP', { dateStyle: 'medium', timeStyle: 'short' })
const label = (m: Member) => m.name + '（話者' + m.position + '）'
const source = (m: Member) => [date(m.at) + '（' + m.sequence + '）', m.mode, m.title].filter(Boolean).join('　')
function usePeople<T>(load: () => Promise<T>, limits?: ReadonlyMap<string, number>) {
  const { store, nav } = useEnv()
  const [attempt, retry] = useState(0)
  const [data, set] = useState<{ value: T; signal: AbortSignal } | 'error'>()
  useLayoutEffect(() => {
    let lifetime = new AbortController()
    let version = 0
    let sub: { unsubscribe(): void } | undefined
    const tab = nav.current()
    const clear = () => {
      lifetime.abort()
      version++
      sub?.unsubscribe()
      sub = undefined
    }
    const stop = () => {
      clear()
      set(undefined)
    }
    const fail = () => {
      clear()
      set('error')
    }
    const start = (expanding: boolean) => {
      clear()
      if (!expanding || document.hidden || nav.current() !== tab) set(undefined)
      lifetime = new AbortController()
      if (document.hidden || nav.current() !== tab || !store.active()) return
      const ticket = version
      const current = () => version === ticket && store.active()
      void reconcile(store.db).then(
        () => {
          if (!current()) return
          sub = liveQuery(async () => {
            try {
              return { value: await load() }
            } catch {
              return null
            }
          }).subscribe({
            next: (v) => {
              if (current()) {
                if (v) {
                  set({ ...v, signal: lifetime.signal })
                } else fail()
              }
            },
            error: () => {
              if (current()) fail()
            },
          })
        },
        () => {
          if (current()) fail()
        },
      )
    }
    const refresh = () => start(false)
    const off = nav.subscribe(refresh)
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('pagehide', stop)
    window.addEventListener('pageshow', refresh)
    store.db.retentionChanges.addEventListener('failed', fail)
    start(!!limits?.size)
    return () => {
      clear()
      off()
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('pagehide', stop)
      window.removeEventListener('pageshow', refresh)
      store.db.retentionChanges.removeEventListener('failed', fail)
    }
  }, [store, attempt, limits])
  const notice =
    data === 'error' ? (
      <WarnCard
        action={
          <ion-button fill="clear" onClick={() => retry(attempt + 1)}>
            再試行
          </ion-button>
        }
      >
        人物を読み込めません。保存期間と端末の空き容量を確認してください。
      </WarnCard>
    ) : !data ? (
      <Hint>読み込み中…</Hint>
    ) : null
  return { notice, ...(data && data !== 'error' ? data : { value: undefined, signal: undefined }) }
}
function Names({ groups, choose }: { groups: Member[][]; choose: (m: Member, event: Event) => void }) {
  const [query, search] = useState('')
  const [count, show] = useState(30)
  const key = (s: string) => s.normalize('NFKC').toLowerCase().trim()
  const found = groups.filter((g) => g.some((m) => key(m.name).includes(key(query))))
  return (
    <>
      <ion-list inset={true}>
        <ion-item>
          <ion-input
            label="名前で絞り込む"
            labelPlacement="stacked"
            value={query}
            clearInput={true}
            onionInput={(e: Event) => {
              search(evValue(e))
              show(30)
            }}
          />
        </ion-item>
        {found.slice(0, count).map((g) => {
          const m = g[0]!
          return (
            <ion-item
              key={JSON.stringify([m.sessionId, m.id])}
              data-testid="person-row"
              button={true}
              detail={true}
              onClick={(event: Event) => choose(m, event)}
            >
              <ion-label class="ion-text-wrap">
                {[...new Set(g.map((p) => p.name))].join('・')}
                <p>
                  {g.length}件の会話　話者{m.position}
                </p>
                <p>{source(m)}</p>
              </ion-label>
            </ion-item>
          )
        })}
        {!found.length && <ion-item>該当する人物はいません。</ion-item>}
      </ion-list>
      {count < found.length && (
        <ion-button expand="block" fill="clear" onClick={() => show(count + 30)}>
          さらに表示
        </ion-button>
      )}
    </>
  )
}
export function PeoplePage({ open }: Open) {
  const { store, nav } = useEnv()
  const { value, notice } = usePeople(() => readDirectory(store.db))
  return (
    <Page title="人物" back={true}>
      {notice}
      <Hint>
        会話の文字起こしを編集して参加者を登録すると、ここに表示されます。別の会話の同じ人は、人物の画面でまとめられます。
      </Hint>
      {value && <Names groups={value} choose={(m) => nav.push(<PersonPage anchor={m} open={open} />)} />}
    </Page>
  )
}
type Details = NonNullable<Awaited<ReturnType<typeof personDetails>>>
function Conversation({ item, open, more }: { item: Details['sources'][number]; more: () => void } & Open) {
  const { member: m, speech, facts, open: pending } = item
  return (
    <ion-list inset={true}>
      <ion-item button={true} detail={true} data-testid="person-source" onClick={() => open(m.sessionId)}>
        <ion-label class="ion-text-wrap">
          {label(m)}
          <p>{source(m)}</p>
        </ion-label>
      </ion-item>
      {facts.length > 0 && (
        <ion-list-header>
          <ion-label>発言に基づく要点（AI）</ion-label>
        </ion-list-header>
      )}
      {facts.map((p) => (
        <ion-item>
          <ion-label class="ion-text-wrap">
            {p.text}
            {p.sources.map((q) => (
              <p>「{q.quote}」</p>
            ))}
          </ion-label>
        </ion-item>
      ))}
      <ion-list-header>
        <ion-label>この会話の未完了事項（{pending.length}）</ion-label>
      </ion-list-header>
      {pending.map((text) => (
        <ion-item>
          <ion-label class="ion-text-wrap">{text}</ion-label>
        </ion-item>
      ))}
      <ion-list-header>
        <ion-label>本人の発言（新しい順）</ion-label>
      </ion-list-header>
      {speech.map((s) => (
        <ion-item key={s.id}>
          <ion-label class="ion-text-wrap">
            <p>{fmtTime(s.at)}</p>
            {s.text}
          </ion-label>
        </ion-item>
      ))}
      {item.more && (
        <ion-button fill="clear" onClick={more}>
          以前の発言を表示
        </ion-button>
      )}
    </ion-list>
  )
}
function PersonPage({ anchor, open }: { anchor: Member } & Open) {
  const { store, overlays } = useEnv()
  const [limits, expand] = useState(new Map<string, number>())
  const { value: v, notice, signal } = usePeople(() => personDetails(store.db, anchor, limits), limits)
  const [editing, edit] = useState(false)
  const { busy, run } = useWrite('人物の変更を保存できませんでした。')
  const pending = useRef<((latest: Details | null | undefined) => void) | null>(null)
  useLayoutEffect(() => {
    pending.current?.(v)
  }, [v])
  function change(m: Member, join: boolean, event: Event) {
    if (!v || !signal || signal.aborted) return
    void run(
      event,
      async (active) => {
        const first = v.group[0]!
        const stale = new AbortController()
        pending.current = (latest) => {
          if (
            JSON.stringify(latest?.group) !== JSON.stringify(v.group) ||
            (join && !latest?.candidates.some((candidate) => JSON.stringify(m) === JSON.stringify(candidate)))
          )
            stale.abort()
        }
        try {
          if (
            !(await overlays.confirm({
              signal: AbortSignal.any([signal, stale.signal]),
              header: join ? '同じ人物としてまとめますか' : 'この会話の参加者を分けますか',
              message:
                (join ? label(first) + '　' + source(first) + ' と ' : '') +
                label(m) +
                '　' +
                source(m) +
                '。会話の内容や参加者名は変わりません。',
              confirm: join ? 'まとめる' : '分ける',
            }))
          )
            return null
          if (signal.aborted || stale.signal.aborted || !active()) return 'expired'
        } finally {
          pending.current = null
        }
        return (await changePerson(store.db, v.group, m, join, () => !signal.aborted && active())) ? 'saved' : 'changed'
      },
      () => edit(false),
    )
  }
  return (
    <Page title="人物の詳細" back={true}>
      {notice}
      {v === null && <Hint>この参加者は削除されました。</Hint>}
      {v && (
        <>
          <ion-list inset={true}>
            <ion-item>
              <ion-label class="ion-text-wrap">
                {[...new Set(v.group.map((p) => p.name))].join('・')}
                <p>{v.group.length}件の会話</p>
                <p>{v.last === null ? '割り当てられた発言はありません' : '最後の発言　' + date(v.last)}</p>
              </ion-label>
            </ion-item>
            <ion-item button={true} disabled={busy} data-testid="person-edit" onClick={() => edit(!editing)}>
              {editing ? '編集を閉じる' : '同じ人物の会話を整理'}
            </ion-item>
          </ion-list>
          {editing ? (
            <>
              {v.group.length > 1 && (
                <ion-list inset={true}>
                  {v.group.map((m) => (
                    <ion-item>
                      <ion-label class="ion-text-wrap">
                        {label(m)}
                        <p>{source(m)}</p>
                      </ion-label>
                      <ion-button
                        slot="end"
                        fill="clear"
                        disabled={busy}
                        data-testid="person-detach"
                        onClick={(event: Event) => change(m, false, event)}
                      >
                        分ける
                      </ion-button>
                    </ion-item>
                  ))}
                </ion-list>
              )}
              <Hint>同じ人を別の会話から選んでください。すでにまとめた人は、先にその会話を分けてください。</Hint>
              <Names groups={v.candidates.map((m) => [m])} choose={(m, event) => change(m, true, event)} />
            </>
          ) : (
            <>
              <Hint>
                未完了事項には他の人の担当分も含まれます。要点はAIの解釈です。会話を開いて元の発言を確認できます。
              </Hint>
              {v.sources.map((item) => (
                <Conversation
                  key={item.member.sessionId}
                  item={item}
                  open={open}
                  more={() => expand(new Map(limits).set(item.member.sessionId, item.speech.length + 20))}
                />
              ))}
            </>
          )}
        </>
      )}
    </Page>
  )
}
