import { liveQuery } from 'dexie'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { currentSources, lookup, type Passage } from '../history'
import { evValue, Hint, Page, useLocalZone, WarnCard } from './common'
import { useEnv } from './env'

type View = 'busy' | 'failed' | 'stale' | Passage[] | null
export function HistoryPage({ open }: { open: (id: string) => void }) {
  const { store, nav } = useEnv()
  const zone = useLocalZone()
  const [query, setQuery] = useState('')
  const [view, setView] = useState<View>(null)
  const [partial, setPartial] = useState(false)
  const [changed, setChanged] = useState(false)
  const request = useRef<AbortController | null>(null)
  const cancel = () => {
    request.current?.abort()
    request.current = null
    setView(null)
    setChanged(false)
    setPartial(false)
  }
  useLayoutEffect(() => {
    function hide() {
      if (document.hidden) cancel()
    }
    const off = nav.subscribe(() => {
      if (nav.current() !== 'sessions') cancel()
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
  const disabled = !query.trim() || tooLong || view === 'busy'
  async function submit() {
    if (disabled || !store.active() || document.hidden) return
    cancel()
    const controller = new AbortController()
    request.current = controller
    const { signal } = controller
    const current = () => !signal.aborted && store.active()
    const stop = (why: View) => {
      if (!current()) return
      controller.abort()
      setView(why)
    }
    setView('busy')
    try {
      const result = await lookup(store.db, query, signal)
      let hits = result.hits
      if (!current()) return
      const sub = liveQuery(() => currentSources(store.db, hits)).subscribe({
        next: (valid) => {
          if (!current()) return
          if (!valid || (!valid.length && hits.length)) return stop('stale')
          if (valid.length !== hits.length) setChanged(true)
          hits = valid
          setPartial(result.incomplete)
          setView(valid)
        },
        error: () => stop('failed'),
      })
      signal.addEventListener('abort', () => sub.unsubscribe(), { once: true })
    } catch {
      stop('failed')
    }
  }
  return (
    <Page title="履歴を検索" back={true}>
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
      <Hint>端末に保存済みの文字起こし・議事録・ヒント・要約・会話名などを探します。AIには送信しません。</Hint>
      {tooLong && <WarnCard>500文字以内で入力してください。</WarnCard>}
      <div class="ion-padding-horizontal">
        {view === 'busy' ? (
          <ion-button expand="block" fill="outline" onClick={cancel}>
            検索を中止
          </ion-button>
        ) : (
          <ion-button expand="block" disabled={disabled} onClick={submit} data-testid="history-submit">
            {view === 'failed' || view === 'stale' ? '再試行' : '検索'}
          </ion-button>
        )}
      </div>
      {view === 'busy' && (
        <div class="empty" role="status">
          履歴を検索しています…
        </div>
      )}
      {view === 'failed' && <WarnCard>履歴を読み込めませんでした。もう一度お試しください。</WarnCard>}
      {partial && Array.isArray(view) && <Hint>検索した会話には録音や保存、議事録に抜けがあるものが含まれます。</Hint>}
      {(view === 'stale' || (changed && Array.isArray(view))) && (
        <WarnCard>記録が変更されました。もう一度検索してください。</WarnCard>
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
              {view.map(({ source: s, label, at, text, kind, ids, before, after, gaps, inferred }) => (
                <ion-item
                  key={JSON.stringify([s.id, kind, ids])}
                  button={s.endedAt !== null}
                  detail={s.endedAt !== null}
                  onClick={() => {
                    if (s.endedAt !== null) open(s.id)
                  }}
                >
                  <ion-label class="ion-text-wrap cue-item session-title">
                    <h2>{[s.title, s.modeName].filter(Boolean).join(' ・ ')}</h2>
                    <p>
                      {new Date(at).toLocaleString('ja-JP', { timeZone: zone })} ・ {label}
                    </p>
                    {inferred && <p>英数字をつなげて推定した候補です</p>}
                    {s.endedAt === null && <p>終了前の記録</p>}
                    {s.saveIncomplete && <p>保存できなかった記録があります</p>}
                    {s.endMinutesLimited && <p>議事録に抜けがあります</p>}
                    {gaps.length > 0 && <p>録音の中断があります</p>}
                    {before && <p>直前の発言 ・ {before}</p>}
                    <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</div>
                    {after && <p>直後の発言 ・ {after}</p>}
                  </ion-label>
                </ion-item>
              ))}
            </ion-list>
          </>
        ))}
    </Page>
  )
}
