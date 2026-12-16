import { useLayoutEffect, useState } from 'preact/hooks'
import { documentCredential, llmForUse, originOf, unsafeModelLabel, validateLlmRecord } from '../config'
import { textProblem } from '../file-text'
import type { LocalFile } from '../files'
import type { LibraryAnswer } from '../library-call'
import type { Passage } from '../library-rank'
import { findPassages, initialSelection } from '../library-search'
import { evValue, Hint, Page } from './common'
import { useData, useEnv } from './env'
import { useRecords } from './people'
import { useOperation } from './recap'

type Scope = { files: LocalFile[]; label: string }
export function LibraryQuestion({ files, label }: Scope) {
  const { store } = useEnv()
  const { value, notice, signal } = useRecords(
    () =>
      store.db.transaction('r', [store.db.files, store.db.deletion], async () => {
        if (await store.db.deletion.get('all')) return false
        const rows = await store.db.files.bulkGet(files.map((f) => f.id))
        return rows.every((f, i) => f && f.title === files[i]?.title && f.folderId === files[i]?.folderId)
      }),
    undefined,
    true,
  )
  return (
    <Page title="資料に質問" back={true}>
      {notice}
      {value === false && <Hint>資料が移動または削除されました。一覧から選び直してください。</Hint>}
      {value && signal && <Questions files={files} label={label} signal={signal} />}
    </Page>
  )
}
const wrap = { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', minWidth: 0 } as const
function Questions({ files, label, signal }: Scope & { signal: AbortSignal }) {
  const op = useOperation()
  const { store, controller } = op.env
  const { settings, pendingAI } = useData()
  const [draft, set] = useState('')
  const [matches, display] = useState<Awaited<ReturnType<typeof findPassages>>>()
  const [limit, more] = useState(6)
  const [review, preview] = useState(false)
  const [selection, select] = useState(new Set<Passage>())
  const [answer, show] = useState<LibraryAnswer>()
  const question = draft.trim()
  const provider = llmForUse(settings, 'actions')
  const target = provider ? originOf(provider.endpoint.baseUrl) + '　' + provider.model : ''
  const issue = !controller.askLibrary
    ? 'この環境ではAIに質問できません。'
    : pendingAI
      ? 'AI設定を保存中です。'
      : !settings.display.showSupport
        ? '会話サポートをオンにしてください。'
        : !provider || validateLlmRecord(provider).length || unsafeModelLabel(target, settings)
          ? 'クイック操作のAIを設定してください。'
          : ''
  const invalid =
    question.length > 1000
      ? '質問は1000文字以内で入力してください。'
      : question && textProblem(question)
        ? '質問の文字を確認してください。'
        : question && documentCredential(question, settings)
          ? 'キーを含む可能性があります。質問を確認してください。'
          : ''
  const selected = matches?.passages.filter((p) => selection.has(p)) ?? []
  const size = selected.reduce((n, p) => n + p.text.length, 0)
  const tooMany = size > 4320 || selected.length > 12
  function clear() {
    op.stop()
    op.report('')
    show(undefined)
    more(6)
    preview(false)
    display(undefined)
    select(new Set())
  }
  useLayoutEffect(() => {
    clear()
  }, [settings, signal, pendingAI])
  function search(e: Event) {
    if (!question || invalid || op.busy) return
    clear()
    void op.run(e, async (lifetime, active) => {
      const valid = () => active() && !signal.aborted && store.get().settings === settings
      try {
        const result = await findPassages(
          store.db,
          files,
          question,
          AbortSignal.any([signal, lifetime]),
          (n) => {
            if (valid()) op.report('資料を検索中　' + n + ' / ' + files.length + '件')
          },
          (value) => documentCredential(value, settings),
        )
        if (!valid()) return
        op.report('')
        display(result)
        select(initialSelection(result.passages))
      } catch {
        lifetime.throwIfAborted()
        if (valid()) op.report('検索を完了できませんでした。対象の資料を絞ってもう一度お試しください。')
      }
    })
  }
  function submit(e: Event) {
    const ask = controller.askLibrary
    if (!ask || !selected.length || tooMany || issue || invalid || !question || op.busy) return
    show(undefined)
    void op.run(e, async (lifetime, active) => {
      op.report('回答と根拠を確認中…')
      const reply = await controller.askLibrary!(
        { files, question, settings, passages: selected },
        AbortSignal.any([signal, lifetime]),
      )
      lifetime.throwIfAborted()
      if (!active() || signal.aborted || store.get().settings !== settings) return
      op.report(reply.message)
      show(reply.answer)
    })
  }
  return (
    <>
      <Hint>
        対象　{label}（{files.length}件）
      </Hint>
      <ion-list inset={true}>
        <ion-item>
          <ion-textarea
            label="質問"
            labelPlacement="stacked"
            rows={3}
            placeholder="青葉の納期はいつですか？"
            data-testid="document-question"
            value={draft}
            disabled={op.busy}
            onionInput={(e: Event) => {
              clear()
              set(evValue(e))
            }}
          />
        </ion-item>
        <ion-item
          button={true}
          disabled={op.busy || !question || !!invalid}
          data-testid="document-search"
          onClick={search}
        >
          抜粋を探す
        </ion-item>
      </ion-list>
      <Hint>{invalid || '検索は端末内で行います。言い換えや訂正を見落とす場合があります。'}</Hint>
      {op.status}
      {answer && (
        <ion-list inset={true}>
          {answer.map((a, i) => (
            <ion-item key={i}>
              <ion-label class="ion-text-wrap" style={wrap} data-testid="document-answer">
                <strong>{a.text}</strong>
                {a.sources.map((s, j) => (
                  <div key={j}>
                    <p>
                      資料{s.ordinal}　{s.title}　{s.first}
                      {s.last !== s.first ? '〜' + s.last : ''}　{s.start}〜{s.end}文字目
                    </p>
                    <div>「{s.quote}」</div>
                    {s.repeated && <div>同じ引用が複数あるため抜粋全体を表示します。{s.text}</div>}
                  </div>
                ))}
              </ion-label>
            </ion-item>
          ))}
        </ion-list>
      )}
      {matches?.skipped && <Hint>認証情報を含む可能性がある資料や抜粋を除外しました。</Hint>}
      {matches && !matches.passages.length && (
        <Hint>該当する抜粋が見つかりませんでした。資料にある言葉で検索してください。</Hint>
      )}
      {matches && matches.passages.length > 0 && !op.busy && (
        <>
          <Hint>
            {review
              ? '送信前の確認です。選択した抜粋だけを表示しています。'
              : matches.omitted
                ? '候補が多いため一部を表示しています。資料を絞ると結果が変わる場合があります。'
                : '検索候補を確認してください。'}
            {!review && '送信する抜粋を選んでください。'}
          </Hint>
          <ion-list inset={true}>
            {(review ? selected : matches.passages.slice(0, limit)).map((p) => (
              <ion-item
                key={p.ordinal + '-' + p.position + '-' + p.text.length}
                button={true}
                data-testid="document-choice"
                disabled={op.busy}
                role="button"
                aria-pressed={selection.has(p)}
                onClick={() => {
                  const next = new Set(selection)
                  if (next.has(p)) next.delete(p)
                  else next.add(p)
                  select(next)
                  if (!next.size) preview(false)
                  show(undefined)
                  op.report('')
                }}
              >
                <ion-label class="ion-text-wrap" style={wrap}>
                  <strong>
                    {selection.has(p) ? '選択中' : '未選択'}　資料{p.ordinal}　{files[p.ordinal - 1]?.title}
                  </strong>
                  <p>
                    {p.position}文字目から{p.revision ? '　訂正などの候補' : ''}
                  </p>
                  <div>{p.text}</div>
                </ion-label>
              </ion-item>
            ))}
          </ion-list>
          {!review && matches.passages.length > limit && (
            <ion-button expand="block" fill="clear" onClick={() => more(limit + 6)}>
              次の候補を表示（残り{matches.passages.length - limit}件）
            </ion-button>
          )}
          <Hint>
            選択中 {selected.length} / 12件　{size} / 4320文字（絵文字などは2文字分）
            {tooMany ? '　上限以内に減らしてください。' : ''}
          </Hint>
          <ion-button
            expand="block"
            fill="outline"
            disabled={!selected.length || (tooMany && !review)}
            data-testid="document-preview"
            onClick={() => preview(!review)}
          >
            {review ? '候補の一覧に戻る' : '選択した抜粋を確認'}
          </ion-button>
          {review && (
            <>
              <Hint>
                {issue ||
                  '質問と選択した資料名・抜粋・位置を ' +
                    target +
                    ' に送信します。確認を含めAIの利用は最大2回です。質問と回答は保存しません。'}
              </Hint>
              <ion-button
                expand="block"
                data-testid="document-send"
                disabled={op.busy || !selected.length || tooMany || !!issue}
                onClick={submit}
              >
                AIに質問する
              </ion-button>
            </>
          )}
        </>
      )}
    </>
  )
}
