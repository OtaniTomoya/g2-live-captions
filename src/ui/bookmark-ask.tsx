import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { searchBookmarks, validBookmarkConnection } from '../bookmarks'
import { containsCredential, llmForUse, originOf, type Settings, unsafeModelLabel, validateLlmRecord } from '../config'
import { abortable } from '../llm/client'
import { manualQuestion } from '../manual'
import { type Turn, usableBookmark } from '../phone-chat'
import type { Hit } from '../search'
import { AnswerMarkdown } from './answer-markdown'
import { CodeAnswer } from './code-answer'
import { evValue, Hint, Page } from './common'
import { useData } from './env'
import { useOperation } from './recap'

const messages = {
  access: '接続先のキーと読み取り権限を確認してください。',
  rate: '利用制限中です。時間をおいてください。',
  unusable: '表示できるリンクがありません。',
  invalid: '検索語か結果を確認してください。認証情報は検索できません。',
  config: '接続先とキーを確認してください。',
  timeout: '検索が時間内に終わりませんでした。',
  network: '検索先に接続できませんでした。',
  cancelled: '検索を中止しました。',
}
const names = { raindrop: 'Raindrop', karakeep: 'Karakeep' }
type Service = keyof typeof names
export function BookmarkAsk({ settings, service, initial }: { settings: Settings; service: Service; initial: string }) {
  const op = useOperation()
  const { store, controller, nav, stackTab } = op.env
  const current = useData()
  const anchor = useRef<HTMLDivElement>(null)
  const [locked, lock] = useState(false)
  const [query, type] = useState('')
  const [hits, list] = useState<Hit[]>([])
  const [selected, select] = useState<Hit>()
  const [draft, set] = useState(initial)
  const [answer, show] = useState<Turn>()
  const row = settings.bookmarks[service]
  const provider = llmForUse(settings, 'actions')
  const target = provider ? originOf(provider.endpoint.baseUrl) + '　' + provider.model : ''
  const [life] = useState(() => new AbortController())
  useLayoutEffect(() => {
    const page = anchor.current?.closest('.ion-page')
    const host = controller.playbackSignal
    function exit() {
      life.abort()
      op.stop()
      lock(true)
      list([])
      select(undefined)
      type('')
      set('')
      show(undefined)
    }
    const off = nav.subscribe(() => {
      if (nav.current() !== stackTab) exit()
    })
    page?.addEventListener('ionViewWillLeave', exit)
    window.addEventListener('pagehide', exit)
    document.addEventListener('visibilitychange', exit)
    host?.addEventListener('abort', exit)
    if (document.hidden || host?.aborted) exit()
    return () => {
      life.abort()
      off()
      page?.removeEventListener('ionViewWillLeave', exit)
      window.removeEventListener('pagehide', exit)
      document.removeEventListener('visibilitychange', exit)
      host?.removeEventListener('abort', exit)
    }
  }, [])
  useLayoutEffect(() => {
    if (current.settings !== settings) {
      life.abort()
      op.stop()
      lock(true)
    }
  }, [current.settings])
  if (
    locked ||
    settings !== current.settings ||
    !row ||
    settings.privateMode ||
    !validBookmarkConnection(row, settings)
  )
    return (
      <Page title="ブックマーク" back={true}>
        <Hint>検索を終了しました。設定を確認して開き直してください。</Hint>
      </Page>
    )
  const question = draft.trim()
  const ready =
    controller.askPhone &&
    provider &&
    settings.display.showSupport &&
    !current.pendingAI &&
    !validateLlmRecord(provider).length &&
    !unsafeModelLabel(target, settings)
  const text = selected && { title: selected.title, content: selected.content }
  const issue = !ready
    ? 'クイック操作のAIと会話サポートを確認してください。'
    : !question || question.length > 2000
      ? '質問を1〜2000文字で入力してください。'
      : manualQuestion(question) !== null
        ? '使い方の検索は元のチャットで行ってください。'
        : containsCredential(question, settings)
          ? 'キーを含む可能性があるため送信できません。'
          : ''
  const run = (e: Event, ask: boolean) =>
    op.run(e, async (signal, active) => {
      const lifetime = AbortSignal.any([signal, life.signal])
      const valid = () => active() && !lifetime.aborted && store.get().settings === settings
      if (!valid()) return
      if (!ask) list([])
      const verified = await abortable(
        store.verifyBookmark(settings, service),
        AbortSignal.any([lifetime, AbortSignal.timeout(5000)]),
      ).catch(() => false)
      if (!valid()) return
      if (!verified) return op.report('設定を確認できません。開き直してください。')
      if (ask) {
        if (issue || !text || !controller.askPhone || !usableBookmark(text, settings)) return
        const result = await controller.askPhone({ settings, question, previous: [], bookmark: text }, lifetime)
        if (!valid()) return
        if ('message' in result) return op.report(result.message)
        show(result.turn)
        return
      }
      const result = await searchBookmarks(row, query, settings, lifetime, valid)
      if (!valid()) return
      if (!result.ok) return op.report(messages[result.reason])
      const usable = result.hits.filter(({ title, content }) => usableBookmark({ title, content }, settings))
      list(usable)
      op.report(
        !usable.length
          ? result.hits.length
            ? messages.unusable
            : '一致するブックマークはありません。'
          : usable.length +
              '件を表示しています。' +
              (result.truncated || usable.length !== result.hits.length ? '一部の結果を省略しました。' : ''),
      )
    })
  return (
    <Page title={names[service] + 'のブックマーク'} back={true}>
      <div ref={anchor} style={{ overflowWrap: 'anywhere' }}>
        {!selected ? (
          <>
            <Hint>
              検索語を {row.origin} に送ります。会話や質問は送りません。検索語は接続先の記録に残る場合があります。
            </Hint>
            <ion-list inset={true}>
              <ion-item>
                <ion-input
                  label="検索語"
                  labelPlacement="stacked"
                  maxlength={160}
                  disabled={op.busy}
                  value={query}
                  onionInput={(e: Event) => {
                    type(evValue(e))
                    list([])
                    op.report('')
                  }}
                />
              </ion-item>
            </ion-list>
            <ion-button
              expand="block"
              disabled={op.busy || !query.trim() || query.trim().length > 160}
              onClick={(e: Event) => run(e, false)}
            >
              ブックマークを検索
            </ion-button>
            <ion-list inset={true}>
              {hits.map((hit) => (
                <ion-item
                  button={true}
                  disabled={op.busy}
                  onClick={() => {
                    select(hit)
                    list([])
                    type('')
                    op.report('')
                  }}
                >
                  <ion-label class="ion-text-wrap">
                    {hit.title}
                    <p>{new URL(hit.url).host}</p>
                    <p>{hit.content}</p>
                  </ion-label>
                </ion-item>
              ))}
            </ion-list>
          </>
        ) : (
          <>
            {answer && (
              <>
                <Hint>{answer.question}</Hint>
                <AnswerMarkdown text={answer.answer.text} settings={settings} />
                {answer.answer.code ? (
                  <CodeAnswer code={answer.answer.code} />
                ) : (
                  answer.answer.notice && <Hint>{answer.answer.notice}</Hint>
                )}
              </>
            )}
            <ion-list inset={true}>
              <ion-item>
                <ion-label class="ion-text-wrap">
                  <h2>{answer ? '添付した出典' : '送信する資料'}</h2>
                  <p style={{ whiteSpace: 'pre-wrap' }}>{selected.title}</p>
                  <p style={{ whiteSpace: 'pre-wrap' }}>{selected.content}</p>
                  <a href={selected.url} rel="noopener noreferrer" target="_blank">
                    出典を開く（{new URL(selected.url).host}）
                  </a>
                </ion-label>
              </ion-item>
            </ion-list>
            {!answer && (
              <>
                <Hint>
                  題名と抜粋、質問だけを {ready ? target : '設定したAI'}{' '}
                  に送ります。保存時の抜粋は現在の内容と異なる場合があります。リンク先の本文は取得しません。履歴には保存しません。
                </Hint>
                <ion-list inset={true}>
                  <ion-item>
                    <ion-textarea
                      label="資料への質問"
                      labelPlacement="stacked"
                      autoGrow={true}
                      value={draft}
                      disabled={op.busy}
                      onionInput={(e: Event) => set(evValue(e))}
                    />
                  </ion-item>
                </ion-list>
                {issue && <Hint>{issue}</Hint>}
                <ion-button expand="block" disabled={op.busy || !!issue} onClick={(e: Event) => run(e, true)}>
                  資料と質問を送信
                </ion-button>
              </>
            )}
            <ion-button
              fill="clear"
              disabled={op.busy}
              onClick={() => {
                show(undefined)
                select(undefined)
                set('')
                op.report('')
              }}
            >
              別の資料を検索
            </ion-button>
          </>
        )}
        {op.status}
      </div>
    </Page>
  )
}
