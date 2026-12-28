import { liveQuery } from 'dexie'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { containsCredential, llmForUse, originOf, validateLlmRecord } from '../config'
import { shortInstruction } from '../generate-mode'
import type { LiveAnswer } from '../live-question'
import { labelCommand } from '../live-speakers'
import { searchNames } from '../search'
import { evValue, Hint, WarnCard } from './common'
import type { LiveSession } from './controller'
import { VoiceInput } from './dictation'
import { useData } from './env'
import { fmtTime, SPEAKER_LABEL } from './format'
import { ConfirmControl, liveControl } from './live-controls'
import { SpeakerEditor } from './live-speakers'
import { useOperation } from './recap'

export function LiveQuestion({ live }: { live: LiveSession }) {
  const { settings, pendingAI } = useData()
  const op = useOperation()
  const ask = op.env.controller.askLive
  const provider = llmForUse(settings, 'actions')
  const [question, set] = useState('')
  const [reply, show] = useState<LiveAnswer>()
  const [usage, setUsage] = useState('')
  const receipt = useRef<Promise<number> | undefined>(undefined)
  useLayoutEffect(
    () => () => {
      receipt.current = undefined
    },
    [],
  )
  const root = useRef<HTMLElement>(null)
  const submitted = useRef(settings)
  const revision = useRef(live.speakerRevision)
  const { env, report } = op
  useLayoutEffect(() => {
    if (reply && revision.current !== live.speakerRevision) {
      show(undefined)
      report('話者が変わったため回答を消しました。')
      return
    }
    if (!reply?.valid) return
    let active = true
    const invalidate = () => {
      if (!active) return
      active = false
      show(undefined)
      report('記録や画面の状態が変わったか、引用元を確認できなくなったため回答を消しました。')
    }
    const lifetime = env.controller.historySignal
    if (submitted.current !== settings || lifetime?.aborted || document.hidden || live.phase !== 'live')
      return invalidate()
    const nav = root.current?.closest('ion-nav')
    const hide = () => {
      if (document.hidden) invalidate()
    }
    const origin = env.nav.current()
    const off = env.nav.subscribe(() => {
      if (env.nav.current() !== origin) invalidate()
    })
    nav?.addEventListener('ionNavWillChange', invalidate)
    lifetime?.addEventListener('abort', invalidate)
    window.addEventListener('pagehide', invalidate)
    document.addEventListener('visibilitychange', hide)
    const sub = liveQuery(reply.valid).subscribe({
      next: (ok) => {
        if (!ok) invalidate()
      },
      error: invalidate,
    })
    return () => {
      active = false
      sub.unsubscribe()
      off()
      nav?.removeEventListener('ionNavWillChange', invalidate)
      lifetime?.removeEventListener('abort', invalidate)
      window.removeEventListener('pagehide', invalidate)
      document.removeEventListener('visibilitychange', hide)
    }
  }, [reply, settings, env, report, live.phase, live.speakerRevision])
  const label = labelCommand(question)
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
    <section ref={root}>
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
              receipt.current = undefined
              setUsage('')
              op.report('')
            }}
          />
        </ion-item>
      </ion-list>
      <VoiceInput
        id={live.id}
        field="question"
        disabled={op.busy}
        useText={(value) => {
          set(value)
          show(undefined)
          receipt.current = undefined
          setUsage('')
          op.report('')
        }}
      />
      {label ? (
        <SpeakerEditor live={live} command={label} clear={() => set('')} />
      ) : command ? (
        <ConfirmControl live={live} command={command} clear={() => set('')} />
      ) : (
        <>
          {problem ? (
            <WarnCard>{problem}</WarnCard>
          ) : (
            <Hint>
              この会話のタブ発言は除きます。質問とこの会話の確定発言から選んだ部分をクイック操作のAI（
              {provider && originOf(provider.endpoint.baseUrl)}
              ）に送り、回答と根拠確認に最大2回分を使います。質問と回答は保存しません。
            </Hint>
          )}
          <Hint>
            プライベートモードや保存しない会話でも、全モードの過去の発言・AI要約・議事録・ヒント、プロフィール、ノート、やることから質問に関連する最大3件（合計1,200文字まで）を同じAIに送ります。
          </Hint>
          {settings.search.enabled && (
            <Hint>
              ウェブ検索はオンです。保存しない会話やプライベートモードでも質問だけで検索の要否を判断し、AIを合計最大3回使います。人名などを含む検索語を
              {searchNames[settings.search.primary]}
              {settings.search.backup
                ? '、障害時には予備の' + searchNames[settings.search.primary === 'tavily' ? 'searxng' : 'tavily']
                : ''}
              に送ります。検索は別料金の場合があります。検索結果の見出しと抜粋を同じAIに送ります。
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
              if (!ask || bad || problem || command || label) return
              void op.run(e, async (signal, active) => {
                show(undefined)
                receipt.current = undefined
                setUsage('')
                submitted.current = settings
                revision.current = live.speakerRevision
                const progress = (spent: number, total = settings.search.enabled ? 3 : 2, stage = '根拠を確認中') =>
                  op.report(stage + '　AI利用 ' + spent + ' / ' + total + '回')
                progress(0)
                const result = await ask(live.id, question, signal, progress)
                if (active()) show(result)
                op.report(active() ? result.message : '質問を中止しました。')
                const count = (n: number) => setUsage('今回のAI利用 ' + n + '回')
                if (result.pendingSpent) {
                  const pending = result.pendingSpent
                  receipt.current = pending
                  setUsage('今回のAI利用回数を集計中です。')
                  void pending.then((n) => {
                    if (receipt.current === pending) count(n)
                  })
                } else count(result.spent)
              })
            }}
          >
            質問する
          </ion-button>
        </>
      )}
      {op.status}
      {usage && <Hint>{usage}</Hint>}
      {reply?.documents === 'unavailable' && (
        <WarnCard>資料を検索できなかったため、資料を除いて回答しました。</WarnCard>
      )}
      {reply?.documents === 'none' && <Hint>今回の質問には資料の抜粋を使っていません。</Hint>}
      {reply?.documents === 'matched' && (
        <Hint>資料は一致した一部だけが対象です。ほかの箇所に訂正や例外があるかもしれません。</Hint>
      )}
      {reply?.web && (
        <Hint>
          {reply.web.mark}
          {reply.web.sources && '　検索結果の抜粋だけを使います。引用の照合は情報の正確さを保証しません。'}
        </Hint>
      )}
      {reply?.web?.sources?.map((source, i) => (
        <div key={i} class="turn other" style={{ overflowWrap: 'anywhere' }}>
          ウェブ出典 {i + 1}　{source.title}
          <br />
          {source.url}
        </div>
      ))}
      {reply?.memoryCount && (
        <Hint>
          過去の記録を{reply.memoryCount}
          件参照しました。AIが作成した内容や古い情報が含まれる場合があります。日付と引用を確認してください。
        </Hint>
      )}
      {reply?.incomplete && (
        <WarnCard>
          一部の発言や記録を省略したか、記録に中断があります。後からの訂正などが抜けている場合があります。
        </WarnCard>
      )}
      {reply?.answer?.map((point, i) => (
        <div key={i} class="turn other" data-testid="live-answer">
          <p>{point.text}</p>
          {point.sources.map((s, n) => (
            <div key={n}>
              <div class="turn-head">
                {'web' in s ? (
                  'ウェブ出典 ' + s.web
                ) : 'memory' in s ? (
                  <>
                    {s.memory}　{s.label}　{new Date(s.at).toLocaleString('ja-JP')}
                  </>
                ) : 'title' in s ? (
                  <>
                    資料「{s.title}」　抜粋は{s.position}文字目から
                  </>
                ) : (
                  <>
                    {fmtTime(s.at)}　{s.label ?? (s.speaker === 'unknown' ? '話者不明' : SPEAKER_LABEL[s.speaker])}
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
