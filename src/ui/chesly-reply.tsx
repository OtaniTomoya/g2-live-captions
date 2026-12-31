import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { prepareReply } from '../chesly-reply'
import { evChecked, evValue, Hint, WarnCard } from './common'
import { EditorVoice } from './dictation'

type Args = Parameters<typeof prepareReply>
type Review = NonNullable<ReturnType<typeof prepareReply>>
const results = {
  blocked: '送信していません。本文・権限・確認期限を確認して受信箱を開き直してください。',
  unknown: '送信結果が不明です。再送する前に必ず Chesly で確認してください。',
  accepted: 'Chesly が返信を受け付けました。配達状況は Chesly で確認してください。',
}

export function ReplyEditor({
  source,
  chat,
  original,
  cancel,
}: {
  source: Args[0]
  chat: Args[1]
  original: Args[2]
  cancel: () => void
}) {
  const [life] = useState(() => new AbortController())
  useLayoutEffect(() => () => life.abort(), [life])
  const [text, write] = useState('')
  const [held, hold] = useState(false)
  const voice = useRef(false)
  const [review, setReview] = useState<Review>()
  const group = chat.type === 'group'
  const [everyone, acknowledge] = useState(false)
  const [approved, approve] = useState(false)
  const [busy, wait] = useState(false)
  const [status, say] = useState('')
  const [warning, warn] = useState('')
  const running = useRef(false)
  const active = useRef<Review | null>(null)
  const back = () => {
    active.current = null
    setReview(undefined)
    approve(false)
    acknowledge(false)
  }
  useLayoutEffect(() => {
    if (!review || busy) return
    const timer = window.setTimeout(() => {
      if (running.current) return
      back()
      warn('確認の期限が切れました。もう一度確認してください。')
    }, 60000)
    return () => window.clearTimeout(timer)
  }, [review, busy])
  const preview = () => {
    if (voice.current || running.current || !source.current()) return
    const next = prepareReply(
      { ...source, signal: AbortSignal.any([life.signal, source.signal]) },
      chat,
      original,
      text,
    )
    if (!next)
      return warn(
        '宛先・送信者名と本文を確認してください。空欄、前後の空白、認証情報や制御文字を含む返信は送れません。',
      )
    warn('')
    active.current = next
    setReview(next)
  }
  async function send() {
    if (
      !review ||
      active.current !== review ||
      !approved ||
      (group && !everyone) ||
      running.current ||
      !source.current()
    )
      return
    running.current = true
    wait(true)
    const outcome = await review.confirm(everyone ? review.target.member_count : undefined)
    if (life.signal.aborted) return
    back()
    write('')
    say(
      group && outcome === 'blocked'
        ? '送信していません。人数・宛先・本文・権限・確認期限を確認して受信箱を開き直してください。'
        : results[outcome],
    )
    wait(false)
  }
  if (status) return <WarnCard>{status}</WarnCard>
  return (
    <>
      <Hint>
        {group ? 'グループ全員への返信' : '個人チャットへの返信'} ・ {chat.network} ・ 受信箱 {chat.account_id}
      </Hint>
      {group && (
        <WarnCard>
          グループ全員宛てです（表示人数 {chat.member_count}
          人）。参加者名簿は確認できません。同じ人数での入れ替わりや最終確認後の変更は検出できません。
        </WarnCard>
      )}
      <ion-item>
        <ion-label class="ion-text-wrap">
          <h2>
            宛先　{chat.name} ・ {chat.id}
          </h2>
          <p>
            返信元　{original.sender.name} ・ {original.id}
            {original.edited ? '（編集済み）' : ''}
          </p>
          <div style={{ whiteSpace: 'pre-wrap' }}>{original.text}</div>
        </ion-label>
      </ion-item>
      {review ? (
        <>
          <ion-item>
            <ion-label class="ion-text-wrap">
              <h2>送信する返信全文</h2>
              <div style={{ whiteSpace: 'pre-wrap' }}>{review.text}</div>
            </ion-label>
          </ion-item>
          <Hint>
            60秒以内に確認してください。送信後は取り消せません。中断した場合は再送前に必ず Chesly で確認してください。
          </Hint>
          <ion-item>
            <ion-checkbox
              class="reply-approval"
              checked={approved}
              disabled={busy}
              onionChange={(e: Event) => approve(evChecked(e))}
            >
              宛先と返信全文を確認しました
            </ion-checkbox>
          </ion-item>
          {group && (
            <ion-item>
              <ion-checkbox
                class="reply-approval"
                checked={everyone}
                disabled={busy}
                onionChange={(e: Event) => acknowledge(evChecked(e))}
              >
                このグループ全員への送信に同意します
              </ion-checkbox>
            </ion-item>
          )}
          <ion-button expand="block" disabled={busy || !approved || (group && !everyone)} onClick={() => void send()}>
            {busy ? '確認・送信中' : group ? 'はい、グループ全員に送信' : 'はい、この相手に返信を送信'}
          </ion-button>
          {!busy && (
            <ion-button expand="block" fill="clear" onClick={back}>
              下書きに戻る
            </ion-button>
          )}
        </>
      ) : (
        <>
          <Hint>
            1〜1,000文字（絵文字などは複数文字）。クラウド音声認識では話した内容が認識先に送られます。確認するまで相手には送信しません。
          </Hint>
          <ion-item>
            <ion-textarea
              autoGrow
              label="返信の下書き"
              labelPlacement="stacked"
              value={text}
              disabled={held}
              autocorrect="off"
              spellcheck={false}
              onionInput={(e: Event) => {
                if (!voice.current) {
                  write(evValue(e))
                  warn('')
                }
              }}
            />
          </ion-item>
          <EditorVoice
            field="reply"
            disabled={false}
            listening={(v) => {
              voice.current = v
              hold(v)
            }}
            useText={(v) => {
              write(v)
              warn('')
            }}
          />
          {warning && <WarnCard>{warning}</WarnCard>}
          <ion-button expand="block" disabled={held || !text.trim() || text.length > 1000} onClick={preview}>
            宛先と返信を確認
          </ion-button>
          <ion-button expand="block" fill="clear" onClick={cancel}>
            返信を破棄
          </ion-button>
        </>
      )}
    </>
  )
}
