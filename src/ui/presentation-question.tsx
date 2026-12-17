import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { containsCredential, documentCredential } from '../config'
import { library, referenceLimit } from '../files'
import { shortInstruction } from '../generate-mode'
import { evChecked, evValue, Hint } from './common'
import type { LiveSession } from './controller'
import { useData, useEnv } from './env'
import { useRecords } from './people'

export function PresentationQuestion({ live }: { live: LiveSession }) {
  const { controller, store, nav } = useEnv()
  const { settings, pendingAI } = useData()
  const hold = live.presentation!.hold!
  const root = useRef<HTMLIonListElement>(null)
  useLayoutEffect(() => {
    const origin = nav.current()
    const stack = root.current?.closest('ion-nav')
    const listeners = new AbortController()
    const options = { signal: listeners.signal }
    const leave = () => {
      if (listeners.signal.aborted) return
      listeners.abort()
      controller.presentationControl?.(live.id, { leave: hold.id })
    }
    const off = nav.subscribe(() => {
      if (nav.current() !== origin) leave()
    })
    stack?.addEventListener('ionNavWillChange', leave, options)
    window.addEventListener('pagehide', leave, options)
    document.addEventListener(
      'visibilitychange',
      () => {
        if (document.hidden) leave()
      },
      options,
    )
    if (document.hidden) leave()
    return () => {
      off()
      leave()
    }
  }, [controller, nav, live.id, hold.id])
  const [question, set] = useState(hold.question)
  const [ids, select] = useState<string[]>(hold.ids)
  const { notice, value } = useRecords(() => library(store.db), undefined, true)
  const valid = shortInstruction.safeParse(question).success && !containsCredential(question, settings)
  const files = value?.items.filter((f) => !documentCredential(f.title, settings))
  const available = ids.filter((id) => files?.some((f) => f.id === id))
  const edit = !hold.busy && !hold.hits
  return (
    <ion-list ref={root} inset={true}>
      <ion-list-header>資料で回答　台本は{live.presentation!.line}行目で待機中</ion-list-header>
      <Hint>録音は続いています。質問と回答は台本に戻ると消えます。発言は録音の保存設定に従います。</Hint>
      <ion-button expand="block" fill="outline" onClick={() => controller.presentationControl?.(live.id, 'return')}>
        {hold.busy ? '中止して台本に戻る' : '台本に戻る'}
      </ion-button>
      {edit ? (
        <>
          <ion-item>
            <ion-textarea
              label="質問"
              labelPlacement="stacked"
              autoGrow={true}
              value={question}
              onionInput={(e: Event) => set(evValue(e))}
            />
          </ion-item>
          {!valid && <Hint>キーや改行を含めず、質問を1〜500文字で入力してください。</Hint>}
          <Hint>今回だけ使う資料を5件まで選びます。端末内で探す間はAIに送りません。</Hint>
          {notice}
          {files?.length === 0 && <Hint>選べる資料がありません。発表前に資料を登録してください。</Hint>}
          {files?.map((file) => (
            <ion-item key={file.id}>
              <ion-checkbox
                class="ion-text-wrap"
                checked={available.includes(file.id)}
                disabled={available.length >= referenceLimit && !available.includes(file.id)}
                onionChange={(e: Event) =>
                  select(evChecked(e) ? [...available, file.id] : available.filter((id) => id !== file.id))
                }
              >
                {file.title}
              </ion-checkbox>
            </ion-item>
          ))}
          <ion-button
            expand="block"
            disabled={!valid || !available.length}
            onClick={() => controller.presentationControl?.(live.id, { question, ids: available })}
          >
            資料から探す
          </ion-button>
        </>
      ) : (
        <ion-item>
          <ion-label class="ion-text-wrap">{hold.question}</ion-label>
        </ion-item>
      )}
      <div role="status" class="hint">
        {hold.message}
      </div>
      {hold.answer?.map((p, i) => (
        <ion-item key={i}>
          <ion-label class="ion-text-wrap">
            {p.text}
            {p.sources.map((s, n) => (
              <p key={n}>
                {hold.hits?.[s.turn - 1]?.title}「{s.quote}」
              </p>
            ))}
          </ion-label>
        </ion-item>
      ))}
      {hold.hits?.map((h, i) => (
        <ion-item key={i}>
          <ion-label class="ion-text-wrap">
            {h.title}　{h.position}文字目から<p style={{ whiteSpace: 'pre-wrap' }}>{h.text}</p>
          </ion-label>
        </ion-item>
      ))}
      {hold.hits && !hold.busy && (
        <>
          {!hold.answer && hold.origin && (
            <>
              <Hint>
                質問と上の資料名・抜粋を {hold.origin}{' '}
                に送ります。回答と照合でAIを最大2回使います。抜粋に漏れや誤りがないか確認してください。
              </Hint>
              <ion-button
                expand="block"
                disabled={!!pendingAI}
                onClick={() => controller.presentationControl?.(live.id, { confirm: hold.ticket })}
              >
                送信してグラスに回答を表示
              </ion-button>
            </>
          )}
          <ion-button expand="block" fill="clear" onClick={() => controller.presentationControl?.(live.id, 'edit')}>
            質問と資料を選び直す
          </ion-button>
        </>
      )}
    </ion-list>
  )
}
