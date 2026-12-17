import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { documentCredential } from '../config'
import { library, referenceLimit } from '../files'
import { shortInstruction } from '../generate-mode'
import { memoryKey } from '../people'
import { evChecked, evValue, Hint } from './common'
import type { LiveSession } from './controller'
import { useData, useEnv } from './env'
import { FolderFilter } from './file-folders'
import { fmtDateTime } from './format'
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
  const valid = shortInstruction.safeParse(question).success && !documentCredential(question, settings)
  const [folder, choose] = useState('all')
  const [query, search] = useState('')
  const [limit, more] = useState(30)
  const { files, names, folders, byId } = useMemo(() => {
    const files = value?.items.filter((f) => !documentCredential(f.title, settings)) ?? []
    const folders = value?.folders.filter((f) => !documentCredential(f.name, settings)) ?? []
    return {
      files,
      folders,
      names: new Map(folders.map((f) => [f.id, f.name])),
      byId: new Map(files.map((f) => [f.id, f])),
    }
  }, [value, settings])
  const available = ids.filter((id) => byId.has(id))
  const scope = folder === 'none' || names.has(folder) ? folder : 'all'
  const found = useMemo(() => {
    const key = memoryKey(query)
    return files.filter(
      (f) => (scope === 'all' || scope === (f.folderId ?? 'none')) && memoryKey(f.title).includes(key),
    )
  }, [files, scope, query])
  const detail = (id?: string) => {
    const file = id && byId.get(id)
    if (!file) return '資料を確認できません'
    return (
      (file.folderId ? (names.get(file.folderId) ?? 'フォルダ名非表示') : '未分類') +
      '　' +
      fmtDateTime(file.createdAt) +
      '　' +
      file.bytes.toLocaleString('ja-JP') +
      ' バイト'
    )
  }
  const source = (n: number) => detail(hold.ids[n])
  const edit = !hold.busy && !hold.hits
  return (
    <ion-list ref={root} inset={true}>
      <ion-list-header>資料で回答　台本は{live.presentation!.line}行目で待機中</ion-list-header>
      <Hint>
        {live.micError
          ? live.micError.message + '　' + live.micError.fix
          : live.noAudio
            ? '音声が届いていません。'
            : 'この操作では録音を一時停止しません。'}
        質問と回答は台本に戻ると消えます。発言は録音の保存設定に従います。
      </Hint>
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
          {value && files.length === 0 && <Hint>選べる資料がありません。発表前に資料を登録してください。</Hint>}
          {value && files.length > 0 && (
            <>
              <FolderFilter
                data={{ ...value, items: files, folders }}
                value={scope}
                disabled={false}
                change={(id) => {
                  choose(id)
                  more(30)
                }}
              />
              <ion-item>
                <ion-input
                  label="資料名で絞り込む"
                  clearInput={true}
                  value={query}
                  onionInput={(e: Event) => {
                    search(evValue(e))
                    more(30)
                  }}
                />
              </ion-item>
              <Hint>
                選択中 {available.length} / {referenceLimit} 件　該当 {found.length} 件
              </Hint>
            </>
          )}
          {found.slice(0, limit).map((file) => (
            <ion-item key={file.id}>
              <ion-checkbox
                class="ion-text-wrap"
                checked={available.includes(file.id)}
                disabled={available.length >= referenceLimit && !available.includes(file.id)}
                onionChange={(e: Event) =>
                  select(evChecked(e) ? [...available, file.id] : available.filter((id) => id !== file.id))
                }
              >
                <span>{file.title}</span>
                <br />
                <ion-note>{detail(file.id)}</ion-note>
              </ion-checkbox>
            </ion-item>
          ))}
          {found.length > limit && (
            <ion-button fill="clear" onClick={() => more(limit + 30)}>
              さらに表示
            </ion-button>
          )}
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
                {hold.hits?.[s.turn - 1]?.title}「{s.quote}」　{source(hold.hits?.[s.turn - 1]?.index ?? -1)}
              </p>
            ))}
          </ion-label>
        </ion-item>
      ))}
      {hold.hits?.map((h, i) => (
        <ion-item key={i}>
          <ion-label class="ion-text-wrap">
            {h.title}　{h.position}文字目から<p>{source(h.index)}</p>
            <p style={{ whiteSpace: 'pre-wrap' }}>{h.text}</p>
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
                disabled={!!pendingAI || hold.hits.some((hit) => !byId.has(hold.ids[hit.index] ?? ''))}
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
