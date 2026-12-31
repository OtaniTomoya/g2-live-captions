import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { listCheslyMessages } from '../chesly'
import { type Excerpts, type InboxMessage, projectMessages, unchangedMessages, unsafeExcerpt } from '../chesly-ask'
import type { Chat } from '../chesly-messages'
import { replyTarget } from '../chesly-reply'
import { type Suggestion, taskQuestion } from '../chesly-suggestions'
import { llmForUse, originOf, unsafeModelLabel, validateLlmRecord } from '../config'
import { ManualDraft } from './chesly-draft'
import { ReplyEditor } from './chesly-reply'
import { Suggestions } from './chesly-suggestions'
import { evChecked, evValue, Hint, WarnCard } from './common'
import { EditorVoice } from './dictation'
import { useData, useEnv } from './env'

const meetingQuestion =
  '会議に備えて、選んだ本文だけを根拠に、合意済みのこと・未解決の点・当日確認したい質問を短くまとめてください。抜粋にない人物関係や時系列を推測せず、不明な点や省略の影響を明示してください。'

type Approval = {
  tasks?: 'email' | 'messages'
  question: string
  excerpts: Excerpts
  selected: InboxMessage[]
  target: string
}
type Props = { rows: InboxMessage[]; chat: Chat; source: Parameters<typeof listCheslyMessages>[0] }
export function ThreadAsk({ rows, chat, source }: Props) {
  const { controller, store } = useEnv()
  const { pendingAI } = useData()
  const { settings } = source
  const [life] = useState(() => new AbortController())
  useLayoutEffect(() => () => life.abort(), [life])
  const [manual, chooseManual] = useState<InboxMessage>()
  const [reply, chooseReply] = useState<InboxMessage>()
  const [editing, edit] = useState(false)
  const [taskMode, chooseTasks] = useState(false)
  const [suggestions, offer] = useState<{ items: Suggestion[]; unchanged: () => Promise<boolean> }>()
  const [ids, select] = useState<string[]>([])
  const [held, hold] = useState(false)
  const voice = useRef(false)
  const listening = (value: boolean) => {
    voice.current = value
    hold(value)
  }
  const [draft, write] = useState('')
  const [review, confirm] = useState<Approval>()
  const [busy, wait] = useState(false)
  const [error, say] = useState('')
  const [answer, show] = useState('')
  const running = useRef(false)
  const provider = llmForUse(settings, 'actions')
  const target = provider ? originOf(provider.endpoint.baseUrl) + '　' + provider.model : ''
  const ready =
    !!controller.askPhone &&
    provider &&
    settings.display.showSupport &&
    !pendingAI &&
    !settings.askAgentId &&
    !validateLlmRecord(provider).length &&
    !unsafeModelLabel(target, settings)
  const selected = rows.filter((m) => ids.includes(m.id))
  const excerpts = projectMessages(selected, settings)
  const question = taskMode ? taskQuestion : draft.trim()
  const current = () => source.current() && !life.signal.aborted && !store.get().pendingAI
  const issue = !ready
    ? '会話サポートとクイック操作のAI設定を確認してください。'
    : !selected.length
      ? '質問に使う本文を選んでください。'
      : taskMode && selected.some((m) => m.truncated)
        ? '省略のない本文だけを選んでください。'
        : !excerpts
          ? '10件・合計6,000文字以内にしてください。認証情報を含む本文は使えません。'
          : !question || question.length > 2000
            ? '質問は1〜2,000文字で入力してください。'
            : unsafeExcerpt(question, settings)
              ? '認証情報を含む質問は送れません。'
              : ''
  const reset = () => {
    confirm(undefined)
    select([])
    edit(false)
    write('')
    say('')
    show('')
    chooseTasks(false)
    offer(undefined)
  }
  async function send() {
    if (!review || running.current || !current() || !ready || review.target !== target || !controller.askPhone) return
    running.current = true
    wait(true)
    say('')
    const signal = AbortSignal.any([source.signal, life.signal])
    const verify = async () => current() && (await source.verify()) && current()
    const unchanged = async () => {
      const result = await listCheslyMessages({ ...source, current, signal }, chat)
      return 'data' in result && unchangedMessages(review.selected, result.data.rows) && (await verify())
    }
    try {
      if (!(await unchanged())) {
        say('本文または許可を再確認できません。受信箱を開き直してください。')
        return
      }
      const response = await controller.askPhone(
        {
          settings,
          question: review.question,
          previous: [],
          inbox: { excerpts: review.excerpts, verify, ...(review.tasks && { tasks: review.tasks }) },
        },
        signal,
      )
      if (!(await verify())) return say('許可が変わったため回答を表示できません。')
      if ('message' in response) return say(response.message)
      if (!(await unchanged()))
        return say('接続または本文を再確認できず回答を表示できません。AIへの送信は完了しています。')
      if (review.tasks) {
        if (!response.suggestions) return say('候補を取得できませんでした。')
        return offer({ items: response.suggestions, unchanged })
      }
      const text = response.turn.answer.text
      if (!text.trim() || unsafeExcerpt(text, settings)) return say('回答を表示できませんでした。')
      show(text)
    } catch {
      say('質問を完了できませんでした。')
    } finally {
      running.current = false
      wait(false)
      confirm(undefined)
      edit(false)
      select([])
      write('')
    }
  }
  if (manual)
    return <ManualDraft source={source} chat={chat} original={manual} cancel={() => chooseManual(undefined)} />
  if (reply) return <ReplyEditor source={source} chat={chat} original={reply} cancel={() => chooseReply(undefined)} />
  if (suggestions) return <Suggestions {...suggestions} current={current} settings={settings} close={reset} />
  if (review)
    return (
      <>
        {!ready && <WarnCard>{issue}</WarnCard>}
        <Hint>
          送信先　{review.target}
          。本文中の個人情報も送信されます。Cheslyで本文を再確認し、以下の抜粋と質問をAIに送ります。中断しても送信済みの内容は取り消せません。
        </Hint>
        {review.excerpts.map((m, i) => (
          <ion-item key={review.selected[i]!.id}>
            <ion-label class="ion-text-wrap">
              <p>
                {m.self ? '自分' : '相手'}
                {m.edited ? ' ・ 編集済み' : ''}
                {m.truncated ? ' ・ 一部省略' : ''}
              </p>
              <div style={{ whiteSpace: 'pre-wrap' }}>{m.text}</div>
            </ion-label>
          </ion-item>
        ))}
        <Hint>
          {review.tasks
            ? (review.tasks === 'email'
                ? '本人の約束・依頼・メール期限を抽出します。'
                : '本人の約束・依頼を抽出します。') + '自動保存しません。'
            : '質問'}
        </Hint>
        <ion-item>
          <ion-label class="ion-text-wrap" style={{ whiteSpace: 'pre-wrap' }}>
            {review.question}
          </ion-label>
        </ion-item>
        <ion-button disabled={busy || !ready} expand="block" onClick={() => void send()}>
          {busy ? '確認・送信中' : review.tasks ? 'この内容で候補を抽出' : 'この内容でAIに質問'}
        </ion-button>
        {!busy && (
          <ion-button expand="block" fill="clear" onClick={() => confirm(undefined)}>
            選択に戻る
          </ion-button>
        )}
      </>
    )
  return (
    <>
      {rows.map((m, i) => (
        <ion-item key={m.id}>
          <ion-label class="ion-text-wrap">
            <p>
              {m.sender.is_me ? '自分' : '相手（' + (m.sender.name || '送信者不明') + '）'} ・{' '}
              {m.at ? new Date(m.at).toLocaleString('ja-JP') : '日時不明'}
              {m.edited ? ' ・ 編集済み' : ''}
            </p>
            {m.subject && <h2>{m.subject}</h2>}
            <div style={{ whiteSpace: 'pre-wrap' }}>{m.text}</div>
            {m.truncated && <p>一部省略</p>}
          </ion-label>
          {!editing && !m.sender.is_me && (chat.type === 'group' || chat.network.toLowerCase() === 'email') && (
            <ion-button
              slot="end"
              fill="outline"
              onClick={() => {
                reset()
                chooseManual(m)
              }}
            >
              下書きのみ
            </ion-button>
          )}
          {!editing && replyTarget(source, chat, m) && (
            <ion-button
              slot="end"
              fill="outline"
              onClick={() => {
                reset()
                chooseReply(m)
              }}
            >
              {chat.type === 'group' ? '全員に返信' : '返信を書く'}
            </ion-button>
          )}
          {editing && (
            <ion-checkbox
              slot="end"
              aria-label={String(i + 1) + '件目を選択'}
              disabled={held}
              checked={ids.includes(m.id)}
              onionChange={(e: Event) => {
                if (!current() || running.current || voice.current) return
                const checked = evChecked(e)
                select((prev) => [...prev.filter((id) => id !== m.id), ...(checked ? [m.id] : [])])
              }}
            />
          )}
        </ion-item>
      ))}

      {answer && (
        <ion-item>
          <ion-label class="ion-text-wrap">
            <h2>AIの回答</h2>
            <div style={{ whiteSpace: 'pre-wrap' }}>{answer}</div>
          </ion-label>
        </ion-item>
      )}
      {error && <WarnCard>{error}</WarnCard>}
      {!!rows.length &&
        (editing ? (
          <>
            <Hint>本文を選択（最大10件・合計6,000文字）。履歴には保存しません。</Hint>
            {!taskMode && (
              <ion-item>
                <ion-textarea
                  label="本文への質問"
                  labelPlacement="stacked"
                  autoGrow
                  disabled={held}
                  value={draft}
                  onionInput={(e: Event) => {
                    if (!voice.current) write(evValue(e))
                  }}
                />
              </ion-item>
            )}
            {!taskMode && (
              <EditorVoice
                field="inbox"
                disabled={!ready || !excerpts || !selected.length}
                listening={listening}
                useText={(text) => {
                  if (current()) write(text)
                }}
              />
            )}
            {held ? (
              <Hint>音声入力を終え、反映するか破棄してから送信内容を確認してください。</Hint>
            ) : (
              issue && <Hint>{issue}</Hint>
            )}
            <ion-button
              expand="block"
              disabled={held || !!issue}
              onClick={() => {
                if (!voice.current && !issue && excerpts && current())
                  confirm({
                    selected,
                    excerpts,
                    question,
                    target,
                    ...(taskMode && { tasks: chat.network === 'email' ? 'email' : 'messages' }),
                  })
              }}
            >
              送信内容を確認
            </ion-button>
            <ion-button expand="block" fill="clear" onClick={reset}>
              {taskMode ? '抽出をやめる' : '質問をやめる'}
            </ion-button>
          </>
        ) : (
          <>
            <ion-button
              expand="block"
              onClick={() => {
                reset()
                edit(true)
              }}
            >
              本文を選んで質問
            </ion-button>
            <ion-button
              expand="block"
              onClick={() => {
                reset()
                write(meetingQuestion)
                edit(true)
              }}
            >
              会議前に本文を要約
            </ion-button>
            <ion-button
              expand="block"
              onClick={() => {
                reset()
                chooseTasks(true)
                edit(true)
              }}
            >
              やることの候補を探す
            </ion-button>
          </>
        ))}
    </>
  )
}
