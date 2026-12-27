import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { AgentRecord, Settings } from '../config'
import { type Preview, type Thread, threads, usable, validTitle } from '../threads'
import { evValue, Hint } from './common'
import type { useOperation } from './recap'

type Selection = { selected: Thread; messages: Preview[] }
type List = { threads: Thread[]; next: boolean; offset: number }
export function useThreads(
  s: Settings,
  row: AgentRecord | undefined,
  op: ReturnType<typeof useOperation>,
  busy: boolean,
  reset: () => void,
) {
  const [selection, select] = useState<Selection>()
  const [list, browse] = useState<List>()
  const state = list ?? selection
  const [name, edit] = useState('')
  const anchor = useRef<HTMLDivElement>(null)
  const { env, run, stop, report } = op
  const available = row && usable(s, row) && !env.controller.demo
  const selected = available && selection?.selected.record === row ? selection.selected : undefined
  const inThread = useRef(false)
  const clear = () => {
    browse(undefined)
    select(undefined)
    edit('')
    if (inThread.current) reset()
    inThread.current = false
  }
  useLayoutEffect(() => {
    if (!available) return
    const page = anchor.current?.closest('.ion-page')
    const leave = () => {
      stop()
      clear()
    }
    const off = env.nav.subscribe(() => {
      if (env.nav.current() !== env.stackTab) leave()
    })
    const hide = () => {
      if (document.hidden) leave()
    }
    page?.addEventListener('ionViewWillLeave', leave)
    document.addEventListener('visibilitychange', hide)
    window.addEventListener('pagehide', leave)
    return () => {
      off()
      page?.removeEventListener('ionViewWillLeave', leave)
      document.removeEventListener('visibilitychange', hide)
      window.removeEventListener('pagehide', leave)
      leave()
    }
  }, [s, row, available])
  if (!available) return {}
  const action = (e: Event, q: Parameters<typeof threads>[2]) => {
    if (busy) return
    return run(e, async (signal, active) => {
      const current = () => active() && env.store.get().settings === s && !env.controller.demo
      if (!current()) return
      if ('title' in q) {
        if (!validTitle(q.title, s)) return report('キーを含まない名前を1〜80文字で入力してください。')
        if (
          !(await env.overlays.confirm({
            signal,
            header: 'スレッドを作成しますか？',
            message: row.label + '（' + row.endpoint.baseUrl + '）に「' + q.title + '」を保存します。',
            confirm: '作成する',
          })) ||
          !current()
        )
          return
      }
      const result = await threads(s, row, q, signal)
      if (!current()) return
      if ('error' in result) return report(result.error)
      if ('selected' in result) {
        if (result.selected !== selected) reset()
        inThread.current = true
        select(result)
        browse(undefined)
        edit('')
      } else browse({ ...result, offset: 'offset' in q ? q.offset : 0 })
    })
  }
  const panel = (
    <div ref={anchor}>
      {selected ? (
        <ion-list inset>
          <ion-item>
            <ion-label class="ion-text-wrap" style={{ overflowWrap: 'anywhere' }}>
              スレッド　{selected.title}
              <p>{selected.id}</p>
              <p>接続先の履歴を使い、質問と回答が保存されます。モデルと生成の上限は接続先の設定に従います。</p>
            </ion-label>
          </ion-item>
        </ion-list>
      ) : (
        <Hint>単発で送信します。スレッドを選ぶと接続先から直近の発言を読み込みます。</Hint>
      )}
      {!busy && (
        <>
          <ion-button fill="clear" onClick={(e: Event) => action(e, { offset: 0 })}>
            スレッド一覧を取得
          </ion-button>
          {state && (
            <ion-button fill="clear" onClick={() => (list ? browse(undefined) : clear())}>
              {list ? '一覧を閉じる' : '単発に戻る'}
            </ion-button>
          )}
          {state && 'threads' in state && (
            <>
              <Hint>名前とIDを確認してください。切り替えると入力と回答が消えます。</Hint>
              <ion-list inset>
                {state.threads.length === 0 && <ion-item>スレッドがありません。</ion-item>}
                {state.threads.map((t) => (
                  <ion-item key={t.id} button detail onClick={(e: Event) => action(e, { thread: t })}>
                    <ion-label class="ion-text-wrap" style={{ overflowWrap: 'anywhere' }}>
                      {t.title}
                      <p>{t.id}</p>
                    </ion-label>
                  </ion-item>
                ))}
              </ion-list>
              {state.offset > 0 && (
                <ion-button fill="clear" onClick={(e: Event) => action(e, { offset: state.offset - 20 })}>
                  前へ
                </ion-button>
              )}
              {state.next && (
                <ion-button fill="clear" onClick={(e: Event) => action(e, { offset: state.offset + 20 })}>
                  次へ
                </ion-button>
              )}
              <ion-list inset>
                <ion-item>
                  <ion-input
                    label="新しいスレッド名"
                    labelPlacement="stacked"
                    value={name}
                    maxlength={80}
                    onionInput={(e: Event) => edit(evValue(e))}
                  />
                </ion-item>
              </ion-list>
              <ion-button fill="outline" onClick={(e: Event) => action(e, { title: name.trim() })}>
                作成して選ぶ
              </ion-button>
            </>
          )}
          {selected && state && 'messages' in state && (
            <>
              <ion-button fill="clear" onClick={(e: Event) => action(e, { thread: selected })}>
                直近の発言を更新
              </ion-button>
              <ion-list inset>
                <ion-list-header>取得時の発言（直近20件から抜粋）</ion-list-header>
                {state.messages.length === 0 && <ion-item>表示できる発言はありません。</ion-item>}
                {state.messages.map((m, i) => (
                  <ion-item key={i}>
                    <ion-label class="ion-text-wrap" style={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>
                      <h3>{m.role === 'user' ? '利用者' : 'Hermes'}</h3>
                      {m.content}
                    </ion-label>
                  </ion-item>
                ))}
              </ion-list>
            </>
          )}
        </>
      )}
    </div>
  )
  return { panel, selected }
}
