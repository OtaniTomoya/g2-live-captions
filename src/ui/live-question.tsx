import { useState } from 'preact/hooks'
import { containsCredential, llmForUse, originOf, validateLlmRecord } from '../config'
import { shortInstruction } from '../generate-mode'
import type { LiveAnswer } from '../live-question'
import { evValue, Hint, WarnCard } from './common'
import type { LiveSession } from './controller'
import { useData } from './env'
import { fmtTime, SPEAKER_LABEL } from './format'
import { ConfirmControl, liveControl } from './live-controls'
import { useOperation } from './recap'

export function LiveQuestion({ live }: { live: LiveSession }) {
  const { settings, pendingAI } = useData()
  const op = useOperation()
  const ask = op.env.controller.askLive
  const provider = llmForUse(settings, 'actions')
  const [question, set] = useState('')
  const [reply, show] = useState<LiveAnswer>()
  const command = liveControl(question)
  const bad = question && (!shortInstruction.safeParse(question).success || containsCredential(question, settings))
  const problem = !ask
    ? 'この環境では質問できません。'
    : pendingAI
      ? 'AI設定を保存中です。'
      : !provider || validateLlmRecord(provider).length
        ? 'クイック操作のAIを設定してください。'
        : !settings.display.showSupport
          ? '会話サポートをオンにしてください。'
          : ''
  return (
    <section>
      <ion-list inset={true}>
        <ion-item>
          <ion-textarea
            label="ここまでの会話に質問・操作"
            labelPlacement="stacked"
            placeholder="例　納期はいつに決まりましたか"
            maxlength={500}
            autoGrow={true}
            disabled={op.busy}
            value={question}
            data-testid="live-question"
            onionInput={(e: Event) => {
              set(evValue(e))
              show(undefined)
              op.report('')
            }}
          />
        </ion-item>
      </ion-list>
      {command ? (
        <ConfirmControl live={live} command={command} clear={() => set('')} />
      ) : (
        <>
          {problem ? (
            <WarnCard>{problem}</WarnCard>
          ) : (
            <Hint>
              質問とこの会話の確定発言から選んだ部分をクイック操作のAI（
              {provider && originOf(provider.endpoint.baseUrl)}
              ）に送り、回答と根拠確認に最大2回分を使います。質問と回答は保存しません。
            </Hint>
          )}
          {live.mode.useReferences && (
            <Hint>
              モードで許可した参考資料も検索します。資料名と一致した抜粋を最大3か所、回答と根拠確認のため同じAIに送ります。
            </Hint>
          )}
          {!live.persisted && <Hint>保存しない会話では直近の最大1,000件・10万文字が対象です。</Hint>}
          {bad && <WarnCard>キーや改行、制御文字を含めず、1〜500文字で入力してください。</WarnCard>}
          <ion-button
            expand="block"
            class="ion-margin-horizontal"
            data-testid="ask-live"
            disabled={!question.trim() || !!bad || !!problem || op.busy}
            onClick={(e: Event) => {
              if (!ask || bad || problem || command) return
              void op.run(e, async (signal, active) => {
                show(undefined)
                const progress = (spent: number) => op.report('根拠を確認中　AI利用 ' + spent + ' / 2回')
                progress(0)
                const result = await ask(live.id, question, signal, progress)
                if (active()) show(result)
                op.report(
                  (active() ? result.message : '質問を中止しました。') + '　今回のAI利用 ' + result.spent + '回',
                )
              })
            }}
          >
            質問する
          </ion-button>
        </>
      )}
      {op.status}
      {reply?.documents === 'unavailable' && (
        <WarnCard>資料を検索できなかったため、発言だけを対象にしました。</WarnCard>
      )}
      {reply?.documents === 'none' && <Hint>今回の質問には資料の抜粋を使っていません。</Hint>}
      {reply?.documents === 'matched' && (
        <Hint>資料は一致した一部だけが対象です。ほかの箇所に訂正や例外があるかもしれません。</Hint>
      )}
      {reply?.incomplete && (
        <WarnCard>一部の発言を省略したか、記録に中断があります。後からの訂正などが抜けている場合があります。</WarnCard>
      )}
      {reply?.answer?.map((point, i) => (
        <div key={i} class="turn other" data-testid="live-answer">
          <p>{point.text}</p>
          {point.sources.map((s, n) => (
            <div key={n}>
              <div class="turn-head">
                {'title' in s ? (
                  <>
                    資料「{s.title}」　抜粋は{s.position}文字目から
                  </>
                ) : (
                  <>
                    {fmtTime(s.at)}　{s.speaker === 'unknown' ? '話者不明' : SPEAKER_LABEL[s.speaker]}
                  </>
                )}
              </div>
              <p style={{ whiteSpace: 'pre-wrap' }}>「{s.quote}」</p>
            </div>
          ))}
        </div>
      ))}
    </section>
  )
}
