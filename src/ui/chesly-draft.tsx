import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { listCheslyMessages } from '../chesly'
import type { InboxMessage } from '../chesly-ask'
import type { Chat } from '../chesly-messages'
import { validReplyText } from '../chesly-reply'
import { evValue, Hint, WarnCard } from './common'
import { EditorVoice } from './dictation'

type Props = {
  source: Parameters<typeof listCheslyMessages>[0]
  chat: Chat
  original: InboxMessage
  cancel: () => void
}
export function ManualDraft({ source, chat, original, cancel }: Props) {
  const [text, write] = useState('')
  const [preview, review] = useState('')
  const [held, hold] = useState(false)
  const voice = useRef(false)
  const [busy, wait] = useState(false)
  const copying = useRef(false)
  const [copied, done] = useState(false)
  const [error, say] = useState('')
  const mounted = useRef(true)
  useLayoutEffect(
    () => () => {
      mounted.current = false
    },
    [],
  )
  const current = () => mounted.current && !source.signal.aborted && source.current()
  const valid = text.length <= 1000 && validReplyText(text, source.settings)
  async function copy() {
    if (copying.current || !preview || !current()) return
    copying.current = true
    wait(true)
    say('')
    let denied = false
    const checkedText = async () => {
      if (!(await source.verify()) || !current() || !validReplyText(preview, source.settings)) {
        denied = true
        throw new Error('permission')
      }
      return preview
    }
    try {
      const clipboard = navigator.clipboard
      if (typeof ClipboardItem === 'function' && typeof clipboard.write === 'function') {
        // WebKit needs the write call itself to run in the original tap.
        const data = checkedText().then((value) => new Blob([value], { type: 'text/plain' }))
        // The browser can reject the write without consuming the item.
        void data.catch(() => {})
        await clipboard.write([new ClipboardItem({ 'text/plain': data })])
      } else {
        await clipboard.writeText(await checkedText())
      }
      if (current()) done(true)
    } catch {
      if (current())
        say(
          denied
            ? '許可を確認できません。受信箱を開き直してください。'
            : 'コピーできませんでした。端末のクリップボード権限を確認してください。',
        )
    } finally {
      copying.current = false
      wait(false)
    }
  }
  return (
    <>
      <Hint>
        {chat.network.toLowerCase() === 'email' ? 'メール' : 'グループ'}
        の返信用下書きです。ここからは送信できません。元のアプリで宛先全員を確認してください。
      </Hint>
      <ion-item>
        <ion-label class="ion-text-wrap">
          <h2>
            {chat.name || '名称なし'} ・ {chat.id}
          </h2>
          <p>
            {chat.network} ・ {chat.account_id} ・ 相手（{original.sender.name || '送信者不明'}） ・{' '}
            {original.at ? new Date(original.at).toLocaleString('ja-JP') : '日時不明'}
            {original.edited ? '（編集済み）' : ''}
            {original.truncated ? '（一部省略）' : ''}
          </p>
          <div style={{ whiteSpace: 'pre-wrap' }}>{original.text}</div>
        </ion-label>
      </ion-item>
      {preview ? (
        <>
          <ion-item>
            <ion-label class="ion-text-wrap">
              <h2>コピーする下書き全文</h2>
              <div style={{ whiteSpace: 'pre-wrap', userSelect: 'text' }}>{preview}</div>
            </ion-label>
          </ion-item>
          <Hint>クリップボードの内容は画面を閉じても残り、他の端末に同期されることがあります。</Hint>
          {error && <WarnCard>{error}</WarnCard>}
          {copied ? (
            <Hint>下書きをコピーしました。まだ送信していません。</Hint>
          ) : (
            <>
              <ion-button expand="block" disabled={busy} onClick={() => void copy()}>
                下書きだけをコピー
              </ion-button>
              <ion-button
                expand="block"
                fill="clear"
                disabled={busy}
                onClick={() => {
                  review('')
                  say('')
                }}
              >
                編集に戻る
              </ion-button>
            </>
          )}
        </>
      ) : (
        <>
          <Hint>1〜1,000文字。クラウド音声認識では話した内容が認識先に送られます。</Hint>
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
                if (!voice.current) write(evValue(e))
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
            useText={write}
          />
          {text && !valid && <Hint>長さ、前後の空白、認証情報や制御文字の有無を確認してください。</Hint>}
          <ion-button
            expand="block"
            disabled={held || !valid}
            onClick={() => {
              if (!voice.current && valid && current()) review(text)
            }}
          >
            コピー内容を確認
          </ion-button>
        </>
      )}
      <ion-button expand="block" fill="clear" disabled={busy} onClick={cancel}>
        {copied ? '本文に戻る' : '下書きを破棄'}
      </ion-button>
    </>
  )
}
