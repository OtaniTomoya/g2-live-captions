import { useLayoutEffect, useState } from 'preact/hooks'
import { validBookmarkConnection } from '../bookmarks'
import { containsCredential, llmForUse, originOf, unsafeModelLabel, validateLlmRecord } from '../config'
import type { SessionRow } from '../db'
import { manualQuestion } from '../manual'
import { type Correction, previewCorrection, saveCorrection, watchCorrection } from '../memory-correction'
import { contextFor, type Turn } from '../phone-chat'
import { AnswerMarkdown } from './answer-markdown'
import { BookmarkAsk } from './bookmark-ask'
import { ChatHistory } from './chat-history'
import { useChatPhoto } from './chat-photo'
import { AttachedSession, SessionPicker } from './chat-session'
import { CheslyReader } from './chesly-reader'
import { CodeAnswer } from './code-answer'
import { evChecked, evValue, Hint, Page } from './common'
import { EditorVoice } from './dictation'
import { useData } from './env'
import { GuideResults } from './manual'
import { usePhoneVoice } from './phone-voice'
import { useOperation } from './recap'

import { AskDestination, TerminalPage } from './terminal'
export function PhoneChat() {
  const { settings } = useData()
  return settings.askAgentId ? <TerminalPage ask key={settings.askAgentId} /> : <StandardChat />
}
function StandardChat() {
  const { settings, pendingAI } = useData()
  const [listening, listen] = useState(false)
  const op = useOperation()
  const { controller, store } = op.env
  const [attachment, attach] = useState<SessionRow | 'pick'>()
  const [save, keep] = useState(false)
  const [shown, show] = useState<string>()
  const [draft, set] = useState('')
  const [turns, update] = useState<(Turn & { id: string })[]>([])
  const [owner, bind] = useState(settings)
  const provider = llmForUse(settings, 'actions')
  const target = provider ? originOf(provider.endpoint.baseUrl) + '　' + provider.model : ''
  const issue = !controller.askPhone
    ? 'この環境では質問できません。'
    : pendingAI
      ? 'AI設定を保存中です。'
      : !settings.display.showSupport
        ? '会話サポートをオンにしてください。'
        : !provider || validateLlmRecord(provider).length || unsafeModelLabel(target, settings)
          ? 'クイック操作のAIを設定してください。'
          : ''
  const voice = usePhoneVoice(!!(op.busy || listening || issue || attachment))
  const question = draft.trim()
  const local = manualQuestion(question)
  const image = useChatPhoto(
    op.busy || listening || voice.busy,
    !!attachment,
    !issue && local === null && owner === settings,
  )
  const [generation, renew] = useState(0)
  const [plan, review] = useState<Correction>()
  useLayoutEffect(() => {
    if (!plan) return
    const expire = () => {
      review(undefined)
      op.report('確認を中止しました。もう一度内容を確認してください。')
    }
    const unsub = op.env.nav.subscribe(() => {
      if (op.env.nav.current() !== op.env.stackTab) expire()
    })
    const off = watchCorrection(store.db, settings, plan, expire)
    window.addEventListener('pagehide', expire)
    document.addEventListener('visibilitychange', expire)
    return () => {
      off()
      unsub()
      window.removeEventListener('pagehide', expire)
      document.removeEventListener('visibilitychange', expire)
    }
  }, [plan])
  const reset = () => {
    review(undefined)
    voice.reset()
    image.clear()
    renew((n) => n + 1)
    op.stop()
    attach(undefined)
    keep(false)
    show(undefined)
    update([])
    set('')
    op.report('')
  }
  useLayoutEffect(() => {
    if (settings === owner) return
    reset()
    bind(settings)
    op.report('設定が変わったためチャットをリセットしました。')
  }, [settings])
  useLayoutEffect(() => {
    if (!attachment) return
    return op.env.nav.subscribe(() => {
      if (op.env.nav.current() !== op.env.stackTab) reset()
    })
  }, [attachment])
  useLayoutEffect(() => show(undefined), [question])
  const invalid =
    question.length > 2000
      ? '質問は2000文字以内にしてください。'
      : containsCredential(question, settings)
        ? 'キーを含む可能性があるため送信できません。'
        : ''
  const disabled = !!(
    (local === null && image.blocked) ||
    voice.busy ||
    listening ||
    op.busy ||
    (local === null && issue) ||
    invalid ||
    !question ||
    owner !== settings
  )
  const send = (e: Event) => {
    if (local !== null) {
      if (disabled) return
      image.clear()
      return show(local)
    }
    return (
      !disabled &&
      op.run(e, async (signal, active) => {
        if (!image.unchanged() || disabled || !controller.askPhone || store.get().settings !== owner) return
        const mode = voice.current.current
        const photo = image.photo
        image.clear()
        const result = await controller.askPhone(
          {
            settings,
            question,
            previous: turns,
            ...(photo ? { photo } : {}),
            ...(photo && image.lensSession ? { lensSession: image.lensSession } : {}),
            save: save && !settings.privateMode,
          },
          signal,
        )
        if (!active() || store.get().settings !== owner) return
        if ('message' in result)
          return op.report(
            result.message + (photo ? '写真を外しました。写真も送る場合はもう一度添付してください。' : ''),
          )
        if (result.storage || result.lensNotice)
          op.report([result.storage, result.lensNotice].filter(Boolean).join(' '))
        update([...turns, { ...result.turn, id: crypto.randomUUID() }].slice(-20))
        set('')
        void voice.play(result.turn.answer.text, mode)
      })
    )
  }
  if (plan && owner === settings)
    return (
      <Page title="記憶を更新" back={true}>
        <Hint>この端末のノートに保存します。後で会話中に記憶を使うと、関連する内容がAIに送られる場合があります。</Hint>
        <ion-list inset={true}>
          {[
            ['項目', plan.title],
            ['変更前', plan.before?.body ?? '新規'],
            ['保存する内容', plan.body],
          ].map(([label, value]) => (
            <ion-item key={label}>
              <ion-label class="ion-text-wrap" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                <h2>{label}</h2>
                {value}
              </ion-label>
            </ion-item>
          ))}
        </ion-list>
        <ion-button
          expand="block"
          data-testid="fact-save"
          disabled={op.busy}
          onClick={(e: Event) =>
            op.run(e, async (_, active) => {
              review(undefined)
              const current = () => active() && store.get().settings === owner
              const result = await saveCorrection(store.db, settings, plan, current)
              if (!current()) return
              if (result === 'saved') set('')
              op.report(result === 'saved' ? '記憶を更新しました。' : '記録が変わりました。もう一度確認してください。')
            })
          }
        >
          この内容で保存
        </ion-button>
        <ion-button expand="block" fill="outline" data-testid="fact-cancel" onClick={() => review(undefined)}>
          取り消す
        </ion-button>
        {op.status}
      </Page>
    )
  if (attachment && owner === settings)
    return (
      <Page title="会話を添付" back={true}>
        {attachment === 'pick' ? (
          <SessionPicker
            cancel={() => attach(undefined)}
            pick={(row) => {
              reset()
              set(draft)
              attach(row)
            }}
          />
        ) : (
          <>
            <ion-button fill="clear" data-testid="chat-detach" onClick={reset}>
              添付を外して新しいチャットへ
            </ion-button>
            <AttachedSession row={attachment} initial={draft} />
          </>
        )}
      </Page>
    )
  return (
    <Page title="AIとチャット" back={true}>
      <AskDestination op={op} disabled={listening || voice.busy || !!attachment || !!image.photo} />
      <ion-list inset={true}>
        <ion-item
          button={true}
          disabled={op.busy || local !== null}
          data-testid="chat-attach"
          onClick={() => {
            if (!op.busy && local === null) {
              voice.reset()
              image.clear()
              attach('pick')
            }
          }}
        >
          会話を添付
        </ion-item>
        {settings.chesly && !settings.privateMode && !controller.demo && (
          <ion-item
            button={true}
            data-testid="chesly-read"
            disabled={op.busy || listening || voice.busy || !!attachment || !!image.photo || image.blocked}
            onClick={() => {
              if (
                op.busy ||
                listening ||
                voice.busy ||
                attachment ||
                image.photo ||
                image.blocked ||
                settings !== store.get().settings
              )
                return
              voice.reset()
              op.env.nav.push(<CheslyReader settings={settings} />)
            }}
          >
            受信箱を開く（Chesly）
          </ion-item>
        )}
        {!settings.privateMode &&
          (['raindrop', 'karakeep'] as const).map((service) => {
            const row = settings.bookmarks[service]
            if (!row || !validBookmarkConnection(row, settings)) return null
            return (
              <ion-item
                button={true}
                disabled={op.busy || listening || voice.busy || !!image.photo || image.blocked || local !== null}
                data-testid={'bookmark-' + service}
                onClick={() => {
                  if (
                    op.busy ||
                    listening ||
                    voice.busy ||
                    image.photo ||
                    image.blocked ||
                    local !== null ||
                    settings !== store.get().settings
                  )
                    return
                  voice.reset()
                  op.env.nav.push(<BookmarkAsk settings={settings} service={service} initial={draft} />)
                }}
              >
                {service === 'raindrop' ? 'Raindrop' : 'Karakeep'}の資料で質問
              </ion-item>
            )
          })}
        <ion-item button={true} data-testid="chat-new" onClick={reset}>
          新しいチャット
        </ion-item>
        <ion-item
          button={true}
          detail={true}
          data-testid="chat-history"
          disabled={op.busy}
          onClick={() => {
            voice.reset()
            image.clear()
            op.env.nav.push(<ChatHistory />)
          }}
        >
          チャット履歴
        </ion-item>
        <ion-item>
          <ion-toggle
            data-testid="chat-save"
            disabled={op.busy || settings.privateMode}
            checked={save && !settings.privateMode}
            onionChange={(e: Event) => keep(evChecked(e))}
          >
            履歴に48時間保存
          </ion-toggle>
        </ion-item>
      </ion-list>
      <Hint>
        {settings.privateMode
          ? 'プライベートモード中は保存しません。'
          : 'オンの間に送った質問と回答（コードを含む）だけをこの端末に保存します。新しいチャットではオフに戻ります。'}
      </Hint>
      <Hint>
        戻ると画面の内容は消えます。保存した履歴は別に残ります。直近20件を表示します。会話を添付しない場合は、保存した会話やウェブを検索しません。回答に確認済みの出典はありません。
      </Hint>
      <Hint>
        {local !== null
          ? '使い方は端末内で確認します。添付やAIへの送信、履歴への保存は行いません。'
          : issue || (
              <>
                送信先　<span style={{ overflowWrap: 'anywhere' }}>{target}</span>
                <br />
                質問と直前の{contextFor(turns).length}
                件のやりとり（コードを含む最大3件）を送ります。送信ごとにAIを1回利用し、料金がかかる場合があります。
              </>
            )}
      </Hint>
      <ion-list inset={true}>
        <ion-item>
          <ion-textarea
            data-testid="chat-input"
            label="質問"
            labelPlacement="stacked"
            autoGrow={true}
            disabled={op.busy}
            value={draft}
            onionInput={(e: Event) => {
              set(evValue(e))
              op.report('')
            }}
          />
        </ion-item>
      </ion-list>
      {invalid && <Hint>{invalid}</Hint>}
      <Hint>「使い方 字幕の幅」のように「使い方」で始めると、端末内で手順を探せます。</Hint>
      {local === null
        ? image.controls
        : (image.photo || image.blocked) && <Hint>使い方を表示すると、選んだ写真は送信せずに外します。</Hint>}
      <EditorVoice key={generation} listening={listen} playing={voice.busy} disabled={op.busy} useText={set} />
      {voice.controls}
      <ion-button expand="block" data-testid="chat-send" disabled={disabled} onClick={send}>
        {local !== null ? '使い方を表示' : op.busy ? '回答を待っています' : image.photo ? '写真と質問を送信' : '送信'}
      </ion-button>
      {local !== null && shown === local && <GuideResults query={local} />}
      {local === null && !settings.privateMode && !image.photo && !image.blocked && (
        <>
          <ion-button
            expand="block"
            fill="outline"
            data-testid="fact-review"
            disabled={!!(op.busy || listening || voice.busy || invalid || !question || owner !== settings)}
            onClick={(e: Event) =>
              op.run(e, async (_, active) => {
                try {
                  const proposed = await previewCorrection(store.db, settings, question)
                  if (active() && image.unchanged() && store.get().settings === owner) review(proposed)
                } catch {
                  if (active())
                    op.report(
                      '記憶を更新できません。項目と内容を「：」で区切り、同名のノートやキーがないか確認してください。',
                    )
                }
              })
            }
          >
            記憶を更新
          </ion-button>
          <Hint>「サラの妹はエイミー」などの一文を、AIに送信せず確認してノートに保存します。</Hint>
        </>
      )}
      {op.status}
      <ion-list inset={true}>
        {owner === settings &&
          turns
            .slice()
            .reverse()
            .map(({ id, question, answer }) => (
              <ion-item key={id}>
                <ion-label class="ion-text-wrap" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                  <h2>{question}</h2>
                  <AnswerMarkdown text={answer.text} settings={settings} />
                  {answer.code ? <CodeAnswer code={answer.code} /> : answer.notice && <p>{answer.notice}</p>}
                </ion-label>
              </ion-item>
            ))}
      </ion-list>
    </Page>
  )
}
