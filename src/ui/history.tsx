import { liveQuery } from 'dexie'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { currentSources, lookup, type Passage, RetentionCheckFailed } from '../history'
import { excerpt, type HistoryAnswer } from '../history-answer'
import { evValue, Hint, Page, useLocalZone, WarnCard } from './common'
import { useEnv } from './env'
import { Manual } from './manual'
import { PhoneChat } from './phone-chat'

type View = 'retention' | 'busy' | 'failed' | 'stale' | Passage[] | null
export function HistoryPage({ open, root = false }: { root?: boolean; open: (id: string) => void }) {
  const { store, nav, stackTab, controller: api } = useEnv()
  const zone = useLocalZone()
  const [query, setQuery] = useState('')
  const [view, setView] = useState<View>(null)
  const [partial, setPartial] = useState(false)
  const [changed, setChanged] = useState(false)
  const [answer, setAnswer] = useState<HistoryAnswer | 'waiting' | null>(null)
  const [spent, setSpent] = useState(0)
  const [asking, setAsking] = useState(false)
  const busy = useRef(false)
  const request = useRef<AbortController | null>(null)
  const cancel = () => {
    request.current?.abort()
    request.current = null
    busy.current = false
    setAnswer(null)
    setView(null)
    setChanged(false)
    setPartial(false)
  }
  useLayoutEffect(() => {
    function hide() {
      if (document.hidden) cancel()
    }
    const off = nav.subscribe(() => {
      if (nav.current() !== stackTab) cancel()
    })
    document.addEventListener('visibilitychange', hide)
    window.addEventListener('pagehide', cancel)
    return () => {
      off()
      request.current?.abort()
      document.removeEventListener('visibilitychange', hide)
      window.removeEventListener('pagehide', cancel)
    }
  }, [])
  const tooLong = Array.from(query.trim()).length > 500
  const disabled = !query.trim() || tooLong || view === 'busy' || answer === 'waiting'
  async function submit(ask = false, expand = false) {
    if ((ask && asking) || busy.current || disabled || !store.active() || document.hidden) return
    cancel()
    busy.current = true
    const controller = new AbortController()
    request.current = controller
    const { signal } = controller
    const current = () => !signal.aborted && store.active()
    const stop = (why: View) => {
      if (!current()) return
      controller.abort()
      busy.current = false
      setAnswer(null)
      setView(why)
    }
    if (ask) {
      const lifetime = api.historySignal
      if (lifetime?.aborted) return stop('stale')
      const exit = () => stop('stale')
      lifetime?.addEventListener('abort', exit, { once: true })
      signal.addEventListener('abort', () => lifetime?.removeEventListener('abort', exit), { once: true })
      const initial = store.get().settings
      const offSettings = store.subscribe(() => {
        if (initial !== store.get().settings || store.get().pendingAI) stop('stale')
      })
      signal.addEventListener('abort', offSettings, { once: true })
    }
    setView('busy')
    try {
      let result = await lookup(store.db, query, signal)
      if (!current()) return
      const charge = () => {
        if (store.active()) setSpent((n) => n + 1)
      }
      let failure: HistoryAnswer | undefined
      if (expand && api.askHistory) {
        setAsking(true)
        setAnswer('waiting')
        let plan: HistoryAnswer
        try {
          plan = await api.askHistory(query, [], signal, charge, 'expand')
        } finally {
          setAsking(false)
        }
        if (!current()) return
        if (plan.stale) return stop('stale')
        if (plan.terms) result = await lookup(store.db, query, signal, plan.terms)
        else failure = plan
      }
      let hits = ask ? [...new Set([...result.hits, ...result.candidates])] : result.hits
      if (!current()) return
      let started = false
      const sub = liveQuery(() => currentSources(store.db, hits)).subscribe({
        next: (valid) => {
          if (!current()) return
          if (!valid || (!valid.length && hits.length)) return stop('stale')
          if (valid.length !== hits.length && ask) return stop('stale')
          if (valid.length !== hits.length) setChanged(true)
          hits = valid
          setPartial(result.incomplete)
          setView(ask ? result.hits : valid)
          if (started) return
          started = true
          if (!ask || !api.askHistory || failure) {
            if (failure) setAnswer(failure)
            busy.current = false
            return
          }
          setAsking(true)
          setAnswer('waiting')
          void api
            .askHistory(query, result.candidates, signal, charge, expand ? 'select' : undefined)
            .then((reply) => {
              if (!current()) return
              if (reply.stale) return stop('stale')
              busy.current = false
              setAnswer(reply)
            })
            .catch(() => {
              if (!current()) return
              busy.current = false
              setAnswer({ message: 'AIへの質問に失敗しました。検索結果を確認してください。' })
            })
            .finally(() => setAsking(false))
        },
        error: () => stop('failed'),
      })
      signal.addEventListener('abort', () => sub.unsubscribe(), { once: true })
    } catch (error) {
      stop(error instanceof RetentionCheckFailed ? 'retention' : 'failed')
    }
  }
  return (
    <Page title={root ? '質問' : '履歴を検索'} back={!root} large={root}>
      {root && (
        <ion-list inset={true}>
          <ion-item
            button={true}
            detail={true}
            data-testid="chat-open"
            onClick={() => {
              cancel()
              nav.push(<PhoneChat />)
            }}
          >
            AIとチャット
          </ion-item>
          <ion-item
            button={true}
            detail={true}
            data-testid="guide-open"
            onClick={() => {
              cancel()
              nav.push(<Manual />)
            }}
          >
            使い方
          </ion-item>
        </ion-list>
      )}
      <ion-list inset={true}>
        <ion-item>
          <ion-input
            type="search"
            label="すべてのモードから検索"
            labelPlacement="stacked"
            placeholder="話題やキーワード"
            clearInput={true}
            autocomplete="off"
            value={query}
            data-testid="history-query"
            onionInput={(e: Event) => {
              cancel()
              setQuery(evValue(e))
            }}
            onKeyDown={(e: KeyboardEvent) => {
              if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) void submit()
            }}
          />
        </ion-item>
      </ion-list>
      <Hint>「検索」は端末内だけで、全モードの文字起こし・議事録・ヒント・要約・会話名などを探します。</Hint>
      {api.askHistory && (
        <Hint>
          「履歴に質問」は質問と発言を最大3件、クイック操作用のAIに送り、回答にあたる発言を表示します。訂正した発言は訂正後の文を使います。クイック操作の最大トークンを使い、送信枠の確保で1日分の上限から1回を使います。会話サポートがオフのときは検索だけ行います。
        </Hint>
      )}
      {api.askHistory && (
        <Hint>
          「言い換えも含めて質問」は、最初に人名などを含む質問文だけを同じAIに送ります。言い換えや訂正を見落とすことがあります。端末で関連する発言を探し、絞れた場合は質問と発言（直後の返事と匿名の話者区分を含む最大3件、計1,200文字）を送ります。候補がなければ最大1回、全体で最大2回分を使います。会話サポートがオフのときは端末内で検索します。
        </Hint>
      )}
      {spent > 0 && (
        <Hint>
          この画面を開いてから1日のAI利用回数を{spent}
          回分使いました。中止しても回数は戻りません。再度質問すると新たに回数を使います。
        </Hint>
      )}
      {asking && answer !== 'waiting' && <Hint>前の質問を終了しています。終了後にもう一度質問できます。</Hint>}
      {tooLong && <WarnCard>500文字以内で入力してください。</WarnCard>}
      <div class="ion-padding-horizontal">
        {view === 'busy' || answer === 'waiting' ? (
          <ion-button expand="block" fill="outline" onClick={cancel}>
            {answer === 'waiting' ? '質問を中止' : '検索を中止'}
          </ion-button>
        ) : (
          <>
            <ion-button expand="block" disabled={disabled} onClick={() => void submit()} data-testid="history-submit">
              {view === 'retention' || view === 'failed' || view === 'stale' ? '再試行' : '検索'}
            </ion-button>
            {api.askHistory && (
              <ion-button
                expand="block"
                fill="outline"
                disabled={disabled || asking}
                data-testid="history-ask"
                onClick={() => void submit(true)}
              >
                履歴に質問
              </ion-button>
            )}
            {api.askHistory && (
              <ion-button
                expand="block"
                fill="outline"
                disabled={disabled || asking}
                data-testid="history-expand"
                onClick={() => void submit(true, true)}
              >
                言い換えも含めて質問
              </ion-button>
            )}
          </>
        )}
      </div>
      {answer === 'waiting' ? (
        <div class="empty" role="status">
          回答の根拠を確認しています…
        </div>
      ) : (
        answer && (
          <ion-list inset={true} data-testid="history-answer">
            <ion-item>
              <ion-label class="ion-text-wrap" role="status">
                {answer.message}
              </ion-label>
            </ion-item>
            {answer.sources && <Hint>後からの訂正を見落としている可能性があります。元の会話も確認してください。</Hint>}
            {answer.sources?.map((h, i) => (
              <ion-item
                key={i}
                button={h.source.endedAt !== null}
                detail={h.source.endedAt !== null}
                onClick={() => {
                  if (h.source.endedAt !== null) open(h.source.id)
                }}
              >
                <ion-label class="ion-text-wrap cue-item session-title">
                  <h2>{h.source.title || h.source.modeName}</h2>
                  <p>
                    {new Date(h.at).toLocaleString('ja-JP', { timeZone: zone })} ・ {h.label}
                  </p>
                  <div style={{ whiteSpace: 'pre-wrap' }}>{excerpt(h)}</div>
                  {h.following && (
                    <>
                      <p>
                        直後の発言 ・ {new Date(h.following.at).toLocaleString('ja-JP', { timeZone: zone })} ・{' '}
                        {h.following.label}
                      </p>
                      <div style={{ whiteSpace: 'pre-wrap' }}>{h.following.text}</div>
                    </>
                  )}
                </ion-label>
              </ion-item>
            ))}
          </ion-list>
        )
      )}
      {view === 'busy' && (
        <div class="empty" role="status">
          履歴を検索しています…
        </div>
      )}
      {view === 'retention' && (
        <WarnCard>
          保存期間を確認できないため検索を中止しました。再試行するか、設定の「会話の保存期間」で自動削除を停止してください。
        </WarnCard>
      )}
      {view === 'failed' && <WarnCard>履歴を読み込めませんでした。もう一度お試しください。</WarnCard>}
      {partial && Array.isArray(view) && <Hint>検索した会話には録音や保存、議事録に抜けがあるものが含まれます。</Hint>}
      {(view === 'stale' || (changed && Array.isArray(view))) && (
        <WarnCard>設定または記録が変更されました。もう一度お試しください。</WarnCard>
      )}
      {Array.isArray(view) &&
        (view.length === 0 ? (
          <div role="status" class="empty">
            一致する記録はありません。
          </div>
        ) : (
          <>
            <Hint>関連度順に最大50件を表示します。日時は端末の時間帯です。新しい記録は再検索すると反映されます。</Hint>
            <ion-list inset={true} data-testid="history-results">
              {view.map(({ source: s, label, at, text, kind, ids, before, after, following, gaps, inferred }) => (
                <ion-item
                  key={JSON.stringify([s.id, kind, ids])}
                  button={s.endedAt !== null}
                  detail={s.endedAt !== null}
                  onClick={() => {
                    if (s.endedAt !== null) {
                      if (busy.current) cancel()
                      open(s.id)
                    }
                  }}
                >
                  <ion-label class="ion-text-wrap cue-item session-title">
                    <h2>{[s.title, s.modeName].filter(Boolean).join(' ・ ')}</h2>
                    <p>
                      {new Date(at).toLocaleString('ja-JP', { timeZone: zone })} ・ {label}
                    </p>
                    {inferred && <p>英数字をつなげて推定した候補です</p>}
                    {kind !== 'task' && s.endedAt === null && <p>終了前の記録</p>}
                    {s.saveIncomplete && <p>保存できなかった記録があります</p>}
                    {s.endMinutesLimited && <p>議事録に抜けがあります</p>}
                    {gaps.length > 0 && <p>録音の中断があります</p>}
                    {before && <p>直前の発言 ・ {before}</p>}
                    <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</div>
                    {after && <p>直後の発言 ・ {after}</p>}
                    {following && (
                      <p>
                        {after ? 'その次の発言' : '直後の発言'} ・{' '}
                        {new Date(following.at).toLocaleString('ja-JP', { timeZone: zone })} ・ {following.label} ・{' '}
                        {following.text}
                      </p>
                    )}
                  </ion-label>
                </ion-item>
              ))}
            </ion-list>
          </>
        ))}
    </Page>
  )
}
