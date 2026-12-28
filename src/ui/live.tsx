import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { agentIssue, agentTypes } from '../agent'
import { containsCredential, llmForUse, type MicSource, originOf, redact } from '../config'
import { shortInstruction } from '../generate-mode'
import { labelCommand } from '../live-speakers'
import { isCaptionsOnly } from '../modes'
import { archiveOrigin } from '../providers'
import { agentModel } from '../terminal'
import { AudioControl } from './audio-archive'
import { CloudRecording } from './cloud-recording'
import { CodeAnswer } from './code-answer'
import { CLOSE_ONLY, evValue, Hint, MicCloseCard, micCloseWarning, Page, StorageWarning, WarnCard } from './common'
import type { LiveCue, LiveSession, MicFailure, UiCueState } from './controller'
import { VoiceInput } from './dictation'
import { type Env, errorText, useController, useData, useEnv } from './env'
import { useExportRecovery } from './export-job'
import { DraftPanel } from './followup'
import {
  cueTag,
  endMinutesNotice,
  fmtClock,
  fmtTime,
  MINUTE_ANSWER_LABEL,
  MINUTE_LABEL,
  MINUTE_UNANSWERED,
  type MinuteLike,
  SAVE_INCOMPLETE_NOTICE,
  SPEAKER_LABEL,
  transcriptItems,
} from './format'
import { ConfirmControl, liveControl } from './live-controls'
import { LiveQuestion } from './live-question'
import { SpeakerEditor, SpeakerPanel } from './live-speakers'
import { VoiceControl } from './live-voice'
import { openUseSheet } from './llm-use-ui'
import { PinPanel } from './pin-panel'
import { PresentationQuestion } from './presentation-question'
import { useOperation } from './recap'
import { SpeechContextList } from './speech-context'
import { TabAudio } from './tab-audio'

/** Live session view (SPEC §11, I-056a, I-100a, §5.7). */

const CUE_STATES: readonly { value: UiCueState; label: string }[] = [
  { value: 'on', label: 'オン' },
  { value: 'quiet', label: '控えめ' },
  { value: 'paused', label: '10分停止' },
  { value: 'off', label: 'オフ' },
]

/** Minutes (SPEC §18.4): oldest first, append-only; shared by the live view and 会話 detail. */
export function MinuteList({
  items,
  empty,
  actions,
}: {
  actions?: (index: number) => import('preact').ComponentChildren
  items: readonly MinuteLike[]
  empty: string
}) {
  if (items.length === 0) return <div class="empty">{empty}</div>
  return (
    <ion-list inset={true} data-testid="minute-list">
      {items.map((m, i) => (
        <ion-item key={`${m.at}-${i}`} lines="full" data-kind={m.kind}>
          <ion-label class="ion-text-wrap cue-item">
            <div>
              <span class="cue-label">{MINUTE_LABEL[m.kind]}</span>
              <span class="cue-quiet">{fmtTime(m.at)}</span>
            </div>
            <div class="cue-text">{m.text}</div>
            {m.kind === 'qa' ? (
              <div class="cue-text">
                <span class="cue-label">{MINUTE_ANSWER_LABEL}</span>
                {m.answer || MINUTE_UNANSWERED}
              </div>
            ) : null}
            {m.kind === 'todo' && actions?.(i)}
          </ion-label>
        </ion-item>
      ))}
    </ion-list>
  )
}

export const MINUTES_EMPTY_LIVE = 'まだありません。数分話すと、ここに話題・質問と答え・決まったことが追加されます。'

export function CueList({ cues }: { cues: readonly LiveCue[] }) {
  const { recovery } = useExportRecovery()
  if (cues.length === 0)
    return (
      <div class="empty">
        役立つことがあると、こことグラスにヒントが出ます。
        <br />
        何もなければ静かにしています。
      </div>
    )
  return (
    <ion-list inset={true} data-testid="cue-list">
      {recovery}
      {[...cues].reverse().map((c) => (
        <ion-item key={c.id} lines="full">
          <ion-label class="ion-text-wrap cue-item">
            <div>
              <span class="cue-label">{cueTag(c)}</span>
              <span class="cue-quiet">
                {fmtTime(c.at)}
                {c.quiet ? '　控えめ（グラスには非表示）' : ''}
              </span>
            </div>
            <div class="cue-text">
              {c.text}
              {c.streaming ? <ion-spinner name="dots" style={{ height: '14px' }} /> : null}
            </div>
            {c.code && !c.streaming && <CodeAnswer code={c.code} />}
            {c.photoCredit === null && <div class="cue-trigger">人物写真を取得できませんでした。</div>}
            {c.photoCredit && (
              <div class="cue-trigger" style={{ overflowWrap: 'anywhere' }}>
                写真の候補（同名の別人の場合があります）
                <br />
                {c.photoCredit.file}
                <br />
                {c.photoCredit.author} {c.photoCredit.attribution}
                <br />
                出典　{c.photoCredit.source}
                <br />
                {c.photoCredit.license}　{c.photoCredit.terms}
                <br />
                縮小・白黒変換{c.photoCredit.terms ? '後も同じライセンスを適用します。' : '済みです。'}
              </div>
            )}
            {c.sources && (
              <div class="cue-trigger" style={{ overflowWrap: 'anywhere' }}>
                検索結果
                <ol>
                  {c.sources.map(({ title, url }) => (
                    <li>
                      {title}
                      <br />
                      {url}
                    </li>
                  ))}
                </ol>
              </div>
            )}
            {c.trigger ? <div class="cue-trigger">「{c.trigger}」</div> : null}
          </ion-label>
        </ion-item>
      ))}
    </ion-list>
  )
}

export function LiveTranscript({ live, dismiss }: { live: LiveSession; dismiss?: (line: number) => void }) {
  const finals = live.transcript.filter((l) => l.final)
  const partials = live.transcript.filter((l) => !l.final)
  const groups: { name: import('../stt/voice-evidence').VoiceLabel | undefined; lines: typeof finals }[] = []
  for (const line of finals) {
    const name = line.source === 'tab' || line.participantId ? undefined : live.estimates?.get(line.id)
    const last = groups.at(-1)
    if (!name && last && last.name === name) last.lines.push(line)
    else groups.push({ name, lines: [line] })
  }
  const turns = groups.flatMap(({ name, lines }) =>
    transcriptItems(lines, [], live.participants)
      .filter((t) => t.kind === 'turn')
      .map((t) => ({ ...t, name, lines })),
  )
  if (turns.length === 0 && !partials.length) return <div class="empty">話し始めると、ここに文字起こしが出ます。</div>
  return (
    <div data-testid="live-transcript">
      {turns.map((t) => (
        <div class={`turn ${t.speaker}`} key={`${t.at}-${t.speaker}`}>
          <div class="turn-head">
            {t.label ?? SPEAKER_LABEL[t.speaker]}　{fmtTime(t.at)}
            {t.name && (
              <>
                　{typeof t.name === 'string' ? '推定・' + t.name : '無記名の推定・' + t.name.temporary}
                {dismiss && (
                  <ion-button
                    size="small"
                    fill="clear"
                    onClick={() => {
                      for (const l of t.lines) dismiss(l.id)
                    }}
                  >
                    推定を消す
                  </ion-button>
                )}
              </>
            )}
          </div>
          {t.paragraphs.map((p) => (
            <p key={p}>{p}</p>
          ))}
        </div>
      ))}
      {partials.map((partial) => (
        <div key={partial.source ?? 'mic'} class={`turn ${partial.speaker === 'self' ? 'self' : 'other'}`}>
          {partial.source === 'tab' && <div class="turn-head">タブ・相手</div>}
          <p class="partial">{partial.text}</p>
        </div>
      ))}
    </div>
  )
}

function isPaused(live: LiveSession): boolean {
  return live.phase === 'paused' || live.phase === 'interrupted'
}

async function showMicAlert(env: Env, live: LiveSession, err: MicFailure, unclosed?: MicSource | null): Promise<void> {
  const other = live.mic === 'glasses' ? 'phone' : 'glasses'
  const closeOnly = unclosed && isPaused(live)
  const v = await env.overlays.ask({
    header: 'マイクを使えません',
    message: `${unclosed ? micCloseWarning(unclosed) : err.message}\n${closeOnly ? CLOSE_ONLY : err.fix}`,
    buttons: [
      { text: '閉じる', value: 'cancel' },
      ...(closeOnly || live.lensOff
        ? []
        : [{ text: other === 'phone' ? 'スマホのマイクに切替' : 'グラスのマイクに切替', value: 'switch' }]),
      { text: '再試行', value: 'retry' },
    ],
  })
  const current = env.controller.getState().live
  if (!current || current.id !== live.id || current.micError !== err || isPaused(current) !== isPaused(live)) return
  try {
    if (v === 'retry') await env.controller.retryMic()
    if (v === 'switch' && !closeOnly) await switchMic(env, other)
  } catch (e) {
    env.overlays.toast(errorText(e, env), 'danger')
  }
}

/** Saves the mic setting; during a session also switches the live mic (SPEC §10). Errors become a toast. */
export async function switchMic(env: Env, mic: MicSource): Promise<void> {
  try {
    const session = env.controller.getState().live
    const tr = env.translate?.getTranslateState()
    const same = env.store.get().settings.mic === mic
    await env.store.saveMic(mic)
    const current = env.controller.getState().live
    if (session && current?.id === session.id && !session.lensOff && !current.lensOff) await env.controller.setMic(mic)
    // A glasses start may override the saved source, so a save with the same value sends no switch.
    if (same && tr?.running && tr.mic !== mic && env.translate?.getTranslateState().running)
      await env.translate.setMic(mic)
  } catch (e) {
    env.overlays.toast(errorText(e, env), 'danger')
  }
}

const MINUTES_END_WARNING = 'このまま終了すると、残りの議事録は作成されません。'

export function RingNotes({ notes, persisted }: { notes: readonly string[] | undefined; persisted: boolean }) {
  if (!notes?.length) return null
  return (
    <ion-list inset>
      <ion-list-header>この会話のメモ（{notes.length}/50）</ion-list-header>
      {notes.map((text, i) => (
        <ion-item key={i}>
          <ion-label class="ion-text-wrap">{text}</ion-label>
        </ion-item>
      ))}
      <Hint>
        {persisted ? 'この会話を削除するとメモも消えます。' : '会話が終わると消えます。'}AIや検索には送りません。
      </Hint>
    </ion-list>
  )
}

export function SaveWarning({ live }: { live: LiveSession }) {
  if (!live.saveFailed && !live.saveIncomplete) return null
  return (
    <WarnCard>
      {live.saveIncomplete ? SAVE_INCOMPLETE_NOTICE : null}
      {live.saveFailed && !live.saveIncomplete ? '会話の保存に失敗しました。' : null}
      {live.saveFailed
        ? 'アプリを閉じると、未保存の内容が失われることがあります。再開時や終了時にも保存を試します。'
        : null}
    </WarnCard>
  )
}

export function MinutesWarning() {
  const env = useEnv()
  return (
    <WarnCard
      action={
        <ion-button
          size="small"
          fill="clear"
          data-testid="minutes-settings"
          onClick={() => openUseSheet(env, 'summary')}
        >
          要約のAIを確認
        </ion-button>
      }
    >
      AIの返事を読み取れず、議事録の作成を止めました。{MINUTES_END_WARNING}
    </WarnCard>
  )
}

function endMessage(live: LiveSession): string {
  const notice = live.transferring
    ? '終了すると転送を中断します。保管先に音声が途中までしか残らない場合があります。'
    : live.transferIncomplete
      ? '転送は完了していません。設定の「保存した音声」で保管先を確認してください。'
      : ''
  return notice + sessionEndMessage(live)
}

function sessionEndMessage(live: LiveSession): string {
  if (!live.persisted) return 'この会話は保存されません。'
  if (live.saveIncomplete) {
    const minutes = live.minutesBlocked ? MINUTES_END_WARNING : live.endMinutesLimited ? endMinutesNotice(live) : ''
    return SAVE_INCOMPLETE_NOTICE + minutes
  }
  if (live.minutesBlocked) return `${MINUTES_END_WARNING}文字起こしと作成済みの議事録は会話タブに保存されます。`
  return live.endMinutesLimited ? endMinutesNotice(live) : 'ここまでの内容は会話タブに保存されます。'
}

/** The glasses can change sessions and a replay or save can finish while the dialog is open. */
export async function endFromPhone(env: Env, id: string): Promise<void> {
  for (;;) {
    const live = env.controller.getState().live
    if (!live || live.id !== id) return
    const message = endMessage(live)
    const ok = await env.overlays.confirm({
      header: 'セッションを終了しますか',
      message,
      confirm: '終了',
      destructive: true,
    })
    if (!ok) return
    const current = env.controller.getState().live
    if (!current || current.id !== id) return
    if (message !== endMessage(current)) continue
    try {
      const result = await env.controller.end()
      await env.store.refreshSessions()
      if (result === 'audioFailed' || result === 'bothIncomplete')
        env.overlays.toast(
          (result === 'bothIncomplete' ? '会話の記録に抜けがあります。' : '') +
            '音声の一部または全部を保存できませんでした。',
          'danger',
        )
      else if (result === 'incomplete') env.overlays.toast('会話を保存しましたが、一部の記録が抜けています')
      else env.overlays.toast(live.persisted ? '保存しました' : '終了しました')
    } catch (e) {
      env.overlays.toast(errorText(e, env), 'danger')
    }
    return
  }
}

function Guidance({ live }: { live: LiveSession }) {
  const { settings, pendingAI } = useData()
  const { controller } = useEnv()
  const [text, set] = useState(live.guidance ?? '')
  const [failure, report] = useState('')
  const label = labelCommand(text)
  const command = liveControl(text)
  const invalid = text && (!shortInstruction.safeParse(text).success || containsCredential(text, settings))
  const host = (use: 'cues' | 'actions') => originOf(llmForUse(settings, use)?.endpoint.baseUrl ?? '') || '未設定'
  const apply = (value: string) => {
    if (value && (command || label)) return
    if (!controller.setGuidance?.(live.id, value))
      return report('指示を変更できませんでした。会話とAIの設定を確認してください。')
    set(value.trim())
    report('')
  }
  return (
    <section data-testid="live-guidance">
      <ion-list inset={true}>
        <ion-item>
          <ion-textarea
            data-testid="guidance"
            label="この会話でのAIへの指示"
            labelPlacement="stacked"
            placeholder="例　数字が食い違うときだけ教えて"
            autoGrow={true}
            maxlength={500}
            counter={true}
            value={text}
            onionInput={(e: Event) => {
              set(evValue(e))
              report('')
            }}
          />
        </ion-item>
      </ion-list>
      {live.phase === 'live' && (
        <VoiceInput
          id={live.id}
          field="guidance"
          useText={(value) => {
            set(value)
            report('')
          }}
        />
      )}
      {live.guidance && <Hint>適用中　{live.guidance}</Hint>}
      <Hint>
        適用後のヒント（{host('cues')}）とクイック操作（{host('actions')}
        ）の送信時に指示を添えます。適用だけでは送信しません。「ヒントを減らして」「ヒントを10分止めて」「録音を一時停止」と入力すると、確認ボタンが出ます。
      </Hint>
      <Hint>
        指示は会話の終了やアプリの再起動、AIの接続先変更で消えます。回答には内容が反映され、保存されることがあります。
      </Hint>
      {invalid && <WarnCard>キーや改行、制御文字を含めず、1〜500文字で入力してください。</WarnCard>}
      {failure && <WarnCard>{failure}</WarnCard>}
      <div style={{ padding: '0 16px' }}>
        {label ? (
          <SpeakerEditor live={live} command={label} clear={() => set(live.guidance ?? '')} />
        ) : command ? (
          <ConfirmControl live={live} command={command} clear={() => set(live.guidance ?? '')} />
        ) : (
          <ion-button
            data-testid="apply-guidance"
            disabled={!!invalid || pendingAI || !text.trim() || text.trim() === live.guidance}
            onClick={() => apply(text)}
          >
            指示を適用
          </ion-button>
        )}
        <ion-button
          data-testid="clear-guidance"
          fill="clear"
          disabled={!live.guidance && !text}
          onClick={() => apply('')}
        >
          解除
        </ion-button>
      </div>
    </section>
  )
}

function LiveAgent({ live }: { live: LiveSession }) {
  const op = useOperation()
  const { settings: s, pendingAI } = useData()
  const [review, setReview] = useState<{ text: string; accept: () => void }>()
  const [reply, show] = useState('')
  const { controller } = op.env
  const run = controller.liveAgent
  const row = s.agents.find((a) => a.id === s.defaultAgentId)
  useLayoutEffect(() => {
    show('')
    op.report('')
    setReview(undefined)
    return op.stop
  }, [s, live.id, live.phase])
  if (!run || !row || controller.demo || s.privateMode || agentIssue(row, s) || live.phase !== 'live') return null
  const start = (e: Event) =>
    op.run(e, async (signal, active) => {
      show('')
      const current = () => active() && op.env.store.get().settings === s && !controller.demo
      if (!current()) return
      let approved = false
      try {
        const result = await run(
          live.id,
          s,
          signal,
          current,
          (text) =>
            new Promise<boolean>((resolve) => {
              setReview({
                text,
                accept: () => {
                  if (!current()) return resolve(false)
                  approved = true
                  setReview(undefined)
                  op.report('回答を待っています。受信を止めても接続先の処理は続く場合があります。')
                  resolve(true)
                },
              })
            }),
        )
        if (current()) {
          op.report(result.message)
          show(result.reply ?? '')
        } else if (approved) op.report('受信を終了しました。接続先で実行結果を確認してください。')
      } finally {
        setReview(undefined)
      }
    })
  return (
    <>
      <ion-button data-testid="live-agent" fill="outline" disabled={pendingAI || op.busy} onClick={start}>
        エージェントへの送信内容を確認
      </ion-button>
      {review && (
        <ion-card>
          <ion-card-header>
            <ion-card-title>
              接続{s.agents.indexOf(row) + 1}　{redact(row.label, s)}
            </ion-card-title>
          </ion-card-header>
          <ion-card-content style={{ overflowWrap: 'anywhere' }}>
            <p>
              {agentTypes[row.kind]}　{agentModel(row)}
            </p>
            <p>{row.endpoint.baseUrl}</p>
            <p>
              相手の発言も含みます。同意を確認してください。接続先で内容が保存され、操作が実行される場合や料金がかかる場合があります。送信後は中止しても操作を取り消せません。
            </p>
            <p style={{ whiteSpace: 'pre-wrap' }}>{review.text}</p>
            <ion-button data-testid="live-agent-send" onClick={review.accept}>
              この内容で送信
            </ion-button>
          </ion-card-content>
        </ion-card>
      )}
      {op.status}
      {reply && <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{reply}</p>}
    </>
  )
}

export function LivePage() {
  const [line, setLine] = useState('')
  const env = useEnv()
  const { live, micCloseSource } = useController()
  const [recordingToken, selectRecording] = useState('')
  const destination = live?.audioConsent && archiveOrigin()
  const preparing = destination && live?.audioConsent === recordingToken
  const [switchingLens, setSwitchingLens] = useState(false)
  const [tab, setTab] = useState<'cues' | 'transcript' | 'minutes' | 'pairs' | 'ask'>('cues')
  const [now, setNow] = useState(Date.now())
  const content = useRef<HTMLElement | null>(null)
  const retrying = useRef(false)
  const alerted = useRef<MicFailure | null>(null)

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])

  // Mic failure alert, once per failure (I-100a).
  const micError = live?.micError ?? null
  useEffect(() => {
    if (live && micError && alerted.current !== micError) {
      alerted.current = micError
      void showMicAlert(env, live, micError, micCloseSource)
    }
    if (!micError) alerted.current = null
  }, [micError])

  // Session ended elsewhere (glasses, Home card): leave the live view.
  const ended = live === null
  useEffect(() => {
    if (ended) env.nav.popToRoot('home')
  }, [ended])

  const captions = live ? isCaptionsOnly(live.mode) : false
  const support = !captions && live?.ai.showSupport
  const minutes = !captions && live?.ai.showMinutes
  const pairs = !!(live?.translating || live?.translations?.length)
  const view =
    (tab === 'pairs' && pairs) || ((tab === 'cues' || tab === 'ask') && support) || (tab === 'minutes' && minutes)
      ? tab
      : 'transcript'
  const transcriptLen = live?.transcript.length ?? 0
  useEffect(() => {
    if (live?.presentation || view !== 'transcript' || document.activeElement?.closest('[data-testid=draft-panel]'))
      return
    const c = content.current as (HTMLElement & { scrollToBottom?: (ms: number) => Promise<void> }) | null
    if (!c?.querySelector('[data-recording-form]')) void c?.scrollToBottom?.(200)
  }, [transcriptLen, view])

  if (!live)
    return (
      <Page title="セッション" back={true}>
        <div class="empty">セッションは終了しました。</div>
      </Page>
    )

  const paused = isPaused(live)

  const end = () => endFromPhone(env, live.id)

  const pauseOrResume = async () => {
    try {
      if (paused) await env.controller.resume()
      else await env.controller.pause()
    } catch (e) {
      env.overlays.toast(errorText(e, env), 'danger')
    }
  }

  const pausedLeft =
    live.cueState === 'paused' && live.cuePausedUntil
      ? Math.max(0, Math.ceil((live.cuePausedUntil - Math.max(now, Date.now())) / 60000))
      : 0

  return (
    <Page
      title={live.mode.name}
      start={
        <ion-button onClick={() => env.nav.popToRoot()} data-testid="minimize">
          最小化
        </ion-button>
      }
      end={
        <span class="lens-clock" style={{ paddingRight: '12px' }}>
          {fmtClock(now - live.startedAt)}
        </span>
      }
      contentRef={(el) => {
        content.current = el
      }}
      footer={
        <>
          {live.persisted ? (
            <StorageWarning compact={true} />
          ) : (
            <div class="ion-text-center">この会話は保存されません。</div>
          )}
          <VoiceControl live={live} />
          {destination && !preparing && (
            <ion-button expand="block" fill="outline" onClick={() => selectRecording(live.audioConsent!)}>
              端末とクラウドに録音する
            </ion-button>
          )}
          <AudioControl live={live} />
          <div class="control-bar">
            <ion-button
              fill="outline"
              disabled={paused && !!live.presentation?.invalid}
              onClick={pauseOrResume}
              data-testid="pause-toggle"
            >
              <ion-icon slot="start" name={paused ? 'play-outline' : 'pause-outline'} />
              {paused ? '再開' : '一時停止'}
            </ion-button>
            <ion-button color="danger" onClick={end} data-testid="end">
              <ion-icon slot="start" name="stop-outline" />
              終了
            </ion-button>
          </div>
        </>
      }
    >
      <div class="lens" data-testid="lens-status">
        {live.phase === 'starting' ? <div>開始中</div> : null}
        <div class="lens-row">
          <span class={`live-dot${paused ? ' paused' : ''}`} />
          <div class={`lens-status grow ${live.statusSeverity ?? ''}`}>{live.statusLine || '　'}</div>
        </div>
      </div>
      {destination && preparing && (
        <CloudRecording
          key={recordingToken}
          token={recordingToken}
          origin={destination}
          close={() => selectRecording('')}
        />
      )}
      {live.translationClockWarning && (
        <p class="hint">端末の時計を確認し、会話を一時停止してから再開すると、新しい発言から翻訳を再開します。</p>
      )}
      {live.presentation &&
        (live.presentation.invalid ? (
          <WarnCard>台本を確認できません。録音を終了してください。</WarnCard>
        ) : live.presentation.hold ? (
          <PresentationQuestion key={live.presentation.hold.id} live={live} />
        ) : (
          <ion-list inset={true}>
            <ion-list-header>
              台本　{live.presentation.line} / {live.presentation.total} 行
            </ion-list-header>
            <ion-item>
              <ion-input
                label="読み始める行"
                type="number"
                min="1"
                max={live.presentation.total}
                value={line}
                onionInput={(e: Event) => setLine(evValue(e))}
              />
              <ion-button
                slot="end"
                disabled={!Number.isInteger(Number(line)) || Number(line) < 1 || Number(line) > live.presentation.total}
                onClick={() => {
                  env.controller.presentationControl?.(live.id, Number(line))
                  setLine('')
                }}
              >
                移動
              </ion-button>
            </ion-item>
            <ion-item button={true} onClick={() => env.controller.presentationControl?.(live.id, 'focus')}>
              {live.presentation.focus ? '集中表示を解除' : '前後の行だけを表示して集中'}
            </ion-item>
            {live.presentation.notice && <Hint>{live.presentation.notice}</Hint>}
            {live.phase === 'live' && (
              <ion-item button={true} onClick={() => env.controller.presentationControl?.(live.id, 'hold')}>
                読み位置を保って資料で回答
              </ion-item>
            )}
            <Hint>スワイプで前後を確認できます。4秒後に読み位置に戻ります。長押しで終了します。</Hint>
          </ion-list>
        ))}
      {!live.presentation && env.controller.setLensOff && (
        <ion-list inset={true}>
          <ion-item>
            <ion-label>
              {live.lensOff ? 'グラス表示オフ' : 'グラス表示オン'}　{live.mic === 'phone' ? 'スマホ' : 'グラス'}マイク
              <p>
                {live.lensOff
                  ? '操作はスマホで行ってください。表示を戻してもスマホのマイクを使います。'
                  : '表示を消すとスマホのマイクで録音を続けます。'}
              </p>
            </ion-label>
          </ion-item>
          <ion-button
            fill="clear"
            expand="block"
            data-testid="live-lens-toggle"
            disabled={switchingLens || live.phase === 'starting' || (paused && !live.lensOff)}
            onClick={async () => {
              if (env.controller.getState().live?.id !== live.id) return
              setSwitchingLens(true)
              try {
                await env.controller.setLensOff?.(!live.lensOff)
              } catch (err) {
                env.overlays.toast(errorText(err, env), 'danger')
              } finally {
                setSwitchingLens(false)
              }
            }}
          >
            {switchingLens ? '切り替え中' : live.lensOff ? 'グラス表示を戻す' : 'グラス表示を消して録音を続ける'}
          </ion-button>
        </ion-list>
      )}
      {live.canRetryStt && env.controller.retryStt && (
        <ion-button
          data-testid="retry-recognition"
          expand="block"
          onClick={async () => {
            const current = env.controller.getState().live
            if (retrying.current || current?.id !== live.id || !current.canRetryStt) return
            retrying.current = true
            try {
              await env.controller.retryStt?.()
            } catch (err) {
              env.overlays.toast(errorText(err, env), 'danger')
            } finally {
              retrying.current = false
            }
          }}
        >
          音声認識を再試行
        </ion-button>
      )}
      <SaveWarning live={live} />
      <SpeechContextList items={live.speechContext} />
      <RingNotes notes={live.ringNotes} persisted={live.persisted} />
      {live.minutesBlocked ? <MinutesWarning /> : null}
      {live.noAudio ? (
        <WarnCard
          action={
            live.mic === 'glasses' ? (
              <ion-button size="small" fill="clear" onClick={() => void switchMic(env, 'phone')}>
                スマホのマイクに切り替える
              </ion-button>
            ) : undefined
          }
        >
          <span data-testid="no-audio">
            音声が届いていません。
            {live.mic === 'glasses'
              ? 'グラスが接続されているか確認してください。'
              : 'スマホのマイクの許可を確認してください。'}
          </span>
        </WarnCard>
      ) : null}
      {paused && micCloseSource ? (
        <MicCloseCard />
      ) : live.micError ? (
        <WarnCard
          action={
            <ion-button size="small" fill="clear" onClick={() => void env.controller.retryMic()}>
              再試行
            </ion-button>
          }
        >
          <span data-testid="mic-error">
            {micCloseSource ? micCloseWarning(micCloseSource) : live.micError.message}　{live.micError.fix}
          </span>
        </WarnCard>
      ) : null}
      {support ? (
        <>
          <ion-list inset={true}>
            <ion-list-header>
              <ion-label>グラスへのヒント{pausedLeft > 0 ? `（あと${pausedLeft}分で再開）` : ''}</ion-label>
            </ion-list-header>
            <ion-item lines="none">
              <ion-segment
                value={live.cueState}
                data-testid="cue-state"
                onionChange={(e: Event) => {
                  const v = evValue(e) as UiCueState
                  if (CUE_STATES.some((c) => c.value === v) && v !== live.cueState) env.controller.setCueState(v)
                }}
              >
                {CUE_STATES.map((c) => (
                  <ion-segment-button value={c.value} key={c.value}>
                    <ion-label>{c.label}</ion-label>
                  </ion-segment-button>
                ))}
              </ion-segment>
            </ion-item>
          </ion-list>
          {live.fewerHints && (
            <>
              <Hint>自動ヒントの確認は最短12秒間隔です。</Hint>
              <ConfirmControl live={live} command="normal" clear={() => {}} undo />
            </>
          )}
          <LiveAgent live={live} />
          <div class="chips" data-testid="quick-actions">
            {live.mode.quickActions.map((q) => (
              <ion-chip
                key={q.id}
                color="primary"
                disabled={live.phase !== 'live'}
                data-action={q.id}
                onClick={() => env.controller.runQuickAction(q.id)}
              >
                <ion-icon name="sparkles-outline" />
                <ion-label>{q.label}</ion-label>
              </ion-chip>
            ))}
            <ion-chip
              color="primary"
              disabled={live.phase !== 'live'}
              data-action="summary"
              onClick={() => env.controller.runSummary()}
            >
              <ion-label>要約</ion-label>
            </ion-chip>
          </div>
        </>
      ) : null}
      <TabAudio key={live.id} live={live} />
      {support && <DraftPanel key={live.id} live={live} />}
      {support || minutes ? (
        <div style={{ padding: '8px 16px 0' }}>
          <ion-segment
            value={view}
            data-testid="live-tabs"
            scrollable={true}
            onionChange={(e: Event) => {
              const v = evValue(e)
              if (v === 'cues' || v === 'transcript' || v === 'minutes' || v === 'pairs' || v === 'ask') setTab(v)
            }}
          >
            {support ? (
              <ion-segment-button value="cues">
                <ion-label>キュー</ion-label>
              </ion-segment-button>
            ) : null}
            <ion-segment-button value="transcript">
              <ion-label>文字起こし</ion-label>
            </ion-segment-button>
            {support && (
              <ion-segment-button value="ask">
                <ion-label>質問</ion-label>
              </ion-segment-button>
            )}
            {pairs ? (
              <ion-segment-button value="pairs">
                <ion-label>対訳</ion-label>
              </ion-segment-button>
            ) : null}
            {minutes ? (
              <ion-segment-button value="minutes">
                <ion-label>議事録</ion-label>
              </ion-segment-button>
            ) : null}
          </ion-segment>
        </div>
      ) : null}
      {view === 'ask' ? (
        <>
          {live.phase === 'live' ? (
            <>
              <PinPanel key={`pin-${live.id}`} live={live} />
              <LiveQuestion key={live.id} live={live} />
              <SpeakerPanel key={live.id} live={live} />
            </>
          ) : (
            <Hint>会話を再開すると質問できます。</Hint>
          )}
          <Guidance key={live.id + ':' + (live.guidance ?? '')} live={live} />
        </>
      ) : view === 'cues' ? (
        <CueList cues={live.cues} />
      ) : view === 'minutes' ? (
        <MinuteList
          items={live.minutes}
          empty={live.minutesBlocked ? '議事録の作成を停止中です。' : MINUTES_EMPTY_LIVE}
        />
      ) : view === 'pairs' ? (
        <section data-testid="live-translations">
          <h3>自動翻訳{live.translating ? '' : '（停止中）'}</h3>
          {!live.translations?.length ? <p>対象の言語の発言を待っています。</p> : null}
          {live.translations
            ?.slice()
            .reverse()
            .map((p) => (
              <div class="turn other" key={p.id}>
                <div class="turn-head">
                  {fmtTime(p.at)}　{p.tabSession !== undefined ? 'タブ・原文' : '原文'}
                </div>
                <p>{p.source}</p>
                <p>
                  <strong>日本語　</strong>
                  {p.note ||
                    p.translation ||
                    (p.state === 'cancelled' ? '中止しました' : p.state === 'queued' ? '順番待ち' : '翻訳中…')}
                </p>
              </div>
            ))}
        </section>
      ) : (
        <LiveTranscript live={live} dismiss={(line) => env.controller.dismissEstimate?.(live.id, line)} />
      )}
    </Page>
  )
}
