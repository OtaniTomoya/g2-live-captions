import { liveQuery } from 'dexie'
import { useEffect, useLayoutEffect, useState } from 'preact/hooks'
import { conversationSetupMessages, conversationUse, localLanguages, type MicSource } from '../config'
import { routeAgent } from '../cues/agent-route'
import { persists } from '../db'
import { suggestedMode, suggestedPreset } from '../mode-suggestion'
import {
  allModes,
  CAPTIONS_ONLY,
  CAPTIONS_ONLY_DETAIL,
  CAPTIONS_ONLY_ID,
  groupModes,
  isAnswerLast,
  isCaptionsOnly,
} from '../modes'
import { REFUSAL } from '../status'
import { MeetingBrief } from './agenda'
import {
  canRetryClose,
  evChecked,
  evValue,
  Hint,
  MicCloseCard,
  Page,
  StorageWarning,
  useLocalZone,
  WarnCard,
} from './common'
import type { LiveSession } from './controller'
import { FirstDay } from './discovery'
import { type Env, errorText, useController, useData, useEnv } from './env'
import { fmtClock, fmtDateTime } from './format'
import { HubLink } from './hub'
import { endFromPhone, LivePage, MinutesWarning, SaveWarning, switchMic } from './live'
import { PresentationPage } from './presentation'
import { SessionDetailPage, TranscriptEditor } from './sessions'
import { MODE_REMOVED } from './store'
import { HomeBrief, TasksPage, useToday } from './tasks'
import { TerminalPage } from './terminal'
import { WeeklyReview } from './weekly'

/** ホーム (SPEC §11, I-098a/c, I-099, I-134a). */

export { allModes, groupModes }

export function MicSegment({
  value,
  onChange,
  disabled = false,
}: {
  value: MicSource
  onChange: (v: MicSource) => void
  disabled?: boolean
}) {
  return (
    <ion-segment
      value={value}
      disabled={disabled}
      data-testid="mic-segment"
      onionChange={(e: Event) => {
        if (disabled) return
        const v = evValue(e)
        if (v === 'glasses' || v === 'phone') onChange(v)
      }}
    >
      <ion-segment-button value="glasses">
        <ion-label>グラス</ion-label>
      </ion-segment-button>
      <ion-segment-button value="phone">
        <ion-label>スマホ</ion-label>
      </ion-segment-button>
    </ion-segment>
  )
}

/** Starts a session, saving the chosen mode / mic first; opens the live view. */
export async function startFromPhone(
  env: Env,
  modeId: string,
  mic: MicSource,
  lensOff = env.store.get().settings.lensOff,
): Promise<boolean> {
  const { store, controller, nav, overlays } = env
  const signal = controller.startSignal
  try {
    if (store.get().pendingLens) throw new Error('グラス表示の設定を保存中です。')
    if (store.get().pendingMic) throw new Error(REFUSAL.micSaving)
    const saveSelection = async (selected: MicSource) => {
      const s = store.get().settings
      if (lensOff) selected = s.mic
      if (s.mic !== selected || (s.activeModeId !== modeId && !isCaptionsOnly({ id: modeId })))
        await store.saveMic(selected, isCaptionsOnly({ id: modeId }) ? undefined : modeId)
      signal?.throwIfAborted()
    }
    await controller.startSession({ modeId, mic, lensOff, saveSelection })
    if (signal?.aborted) return false
  } catch (e) {
    if (signal?.aborted) return false
    overlays.toast(errorText(e, env), 'danger')
    return false
  }
  nav.selectTab('home')
  nav.popToRoot()
  nav.push(<LivePage />)
  return true
}

function setupMessages(messages: readonly string[]) {
  return messages.map((message) => <div key={message}>{message}</div>)
}

function StartNotices({ mode }: { mode: import('../modes').Mode | undefined }) {
  const { settings: s } = useData()
  const { store } = useEnv()
  if (!mode) return null
  const targets = (['cueAgent', 'actionAgent'] as const).flatMap((surface) => {
    const row = routeAgent(s, mode, surface)
    return row ? [(surface === 'cueAgent' ? 'ヒント' : 'クイック操作') + 'は接続' + (s.agents.indexOf(row) + 1)] : []
  })
  const index = s.agents.findIndex((a) => a.id === s.defaultAgentId)
  return (
    <>
      {targets.length > 0 && s.display.showSupport && (
        <WarnCard>
          {targets.join('、')}
          に発言を送ります。失敗時は通常のAIにも送ります。接続先で記録や課金、操作が行われる場合があります。全員の同意を得てください。
        </WarnCard>
      )}
      {persists(mode) && store.memoryDestination() && (
        <WarnCard>
          会話終了後、要約を接続{index + 1}
          に自動送信します。接続先に記録が残ることがあります。全員の同意を得てください。
        </WarnCard>
      )}
    </>
  )
}

export function StartSheet({ close, initialModeId }: { close: () => void; initialModeId?: string }) {
  const env = useEnv()
  const { settings, modes, pendingMic, pendingAI, pendingLens } = useData()
  useEffect(() => {
    void env.store.refreshStorage()
  }, [env])
  const list = allModes(modes)
  const [choice, setModeId] = useState(
    initialModeId ?? (list.some((m) => m.id === settings.activeModeId) ? settings.activeModeId : (list[0]?.id ?? '')),
  )
  const modeId = list.some((m) => m.id === choice) ? choice : ''
  const [override, setLensOff] = useState<boolean>()
  const lensOff = override ?? settings.lensOff
  const [mic, setMic] = useState<MicSource>(settings.mic)
  const [busy, setBusy] = useState(false)
  const captions = isCaptionsOnly({ id: modeId })
  const issues = conversationSetupMessages(settings, captions ? null : undefined)

  return (
    <>
      <ion-header>
        <ion-toolbar>
          <ion-title>セッションを開始</ion-title>
          <ion-buttons slot="end">
            <ion-button onClick={close}>閉じる</ion-button>
          </ion-buttons>
        </ion-toolbar>
      </ion-header>
      <ion-content color="light">
        <StartNotices mode={list.find((m) => m.id === modeId)} />
        {list.find((m) => m.id === modeId)?.namedLookup && settings.search.enabled && settings.display.showSupport && (
          <WarnCard>
            企業名・人名を自動で検索先に送ります。
            {settings.search.portraits && '写真の取得時は記事名と画像名をWikimediaにも送ります。'}
            プライベート・保存しない会話も対象です。
          </WarnCard>
        )}
        {list.find((m) => m.id === modeId)?.quickActions.some(isAnswerLast) &&
          settings.search.enabled &&
          settings.display.showSupport && (
            <WarnCard>「回答」でウェブ検索を使う場合があります。プライベート・保存しない会話も対象です。</WarnCard>
          )}
        {!settings.localSpeech && settings.fallbackSpeech && (
          <Hint>
            切断時は端末内（{localLanguages[settings.fallbackSpeech]}）で認識し、再接続後に音声送信を再開します。
          </Hint>
        )}
        {settings.localSpeech && (
          <Hint>音声は端末内で認識します（{localLanguages[settings.localSpeech]}）。AI機能には文字が送られます。</Hint>
        )}
        {settings.privateMode ? (
          <WarnCard>プライベートモード　新しい会話は保存されず、復元できません。</WarnCard>
        ) : (
          <StorageWarning />
        )}
        <ion-radio-group
          value={modeId}
          onionChange={(e: Event) => {
            if (!busy) setModeId(evValue(e))
          }}
          data-testid="start-modes"
        >
          {groupModes(list).map((g) => (
            <ion-list inset={true} key={g.category === null ? CAPTIONS_ONLY_ID : `category:${g.category}`}>
              {g.category === null ? null : (
                <ion-list-header>
                  <ion-label>{g.category}</ion-label>
                </ion-list-header>
              )}
              {g.modes.map((m) => (
                <ion-item key={m.id}>
                  <ion-radio value={m.id} disabled={busy} justify="space-between" data-mode={m.id}>
                    {isCaptionsOnly(m) ? (
                      <ion-label style={{ whiteSpace: 'normal' }}>
                        {m.name}
                        <p>{CAPTIONS_ONLY_DETAIL}</p>
                      </ion-label>
                    ) : (
                      m.name
                    )}
                  </ion-radio>
                </ion-item>
              ))}
            </ion-list>
          ))}
        </ion-radio-group>
        <ion-list inset={true}>
          <ion-list-header>
            <ion-label>マイク</ion-label>
          </ion-list-header>
          <ion-item lines="none">
            <ion-toggle
              data-testid="start-lens-off"
              checked={lensOff}
              disabled={busy}
              onionChange={(e: Event) => setLensOff(evChecked(e))}
            >
              今回はグラス表示をオフ
            </ion-toggle>
          </ion-item>
          <ion-item lines="none">
            {lensOff ? (
              <ion-label>
                スマホのマイクを使います。<p>操作はスマホで行ってください。</p>
              </ion-label>
            ) : (
              <MicSegment value={mic} onChange={setMic} disabled={busy} />
            )}
          </ion-item>
        </ion-list>
        {modeId && !captions ? (
          <div class="ion-padding-horizontal">
            会話サポート {settings.display.showSupport ? 'オン' : 'オフ'}　議事録{' '}
            {settings.display.showMinutes ? 'オン' : 'オフ'}
          </div>
        ) : null}
        {!modeId ? (
          <WarnCard>{MODE_REMOVED}</WarnCard>
        ) : issues.length > 0 ? (
          <WarnCard
            action={
              <ion-button
                size="small"
                fill="clear"
                onClick={() => {
                  close()
                  env.nav.selectTab('settings')
                }}
              >
                設定を開く
              </ion-button>
            }
          >
            {setupMessages(issues)}
          </WarnCard>
        ) : null}
        <div class="ion-padding">
          <ion-button
            expand="block"
            data-testid="start-go"
            disabled={busy || !!pendingLens || !!pendingAI || !!pendingMic || issues.length > 0 || !modeId}
            onClick={async () => {
              if (busy || pendingLens || pendingAI || pendingMic || !modeId || issues.length > 0) return
              setBusy(true)
              const ok = await startFromPhone(env, modeId, mic, lensOff)
              setBusy(false)
              if (ok) close()
            }}
          >
            {busy ? <ion-spinner name="crescent" /> : '開始'}
          </ion-button>
        </div>
      </ion-content>
    </>
  )
}

export function openStartSheet(env: Env, initialModeId?: string): void {
  let h: { dismiss(): void } | null = null
  const close = () => h?.dismiss()
  h = env.overlays.present(
    initialModeId === undefined ? (
      <StartSheet close={close} />
    ) : (
      <StartSheet close={close} initialModeId={initialModeId} />
    ),
    { sheet: 0.92 },
  )
}

function useNow(ms: number): number {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(t)
  }, [ms])
  return now
}

export function LiveBanner({ live }: { live: LiveSession }) {
  const env = useEnv()
  const now = useNow(1000)
  return (
    <button type="button" class="live-banner" data-testid="live-banner" onClick={() => env.nav.push(<LivePage />)}>
      <span class="live-dot" />
      <div class="lens-row grow">
        <div class="grow">
          <div style={{ fontWeight: 600 }}>
            {live.mode.name}　{live.phase === 'starting' ? '開始中' : '記録中'}
          </div>
          <div class="lens-status" style={{ fontSize: '13px' }}>
            {live.lensOff ? 'グラス表示オフ・スマホマイク　' : ''}
            {live.statusLine}
          </div>
        </div>
        <span class="lens-clock">{fmtClock(now - live.startedAt)}</span>
      </div>
    </button>
  )
}

/** Paused / Interrupted card (I-138, SPEC §10): 再開 / 終了. */
export function ResumeCard({ live }: { live: LiveSession }) {
  const zone = useLocalZone()
  const env = useEnv()
  const interrupted = live.phase === 'interrupted'
  const end = () => endFromPhone(env, live.id)
  return (
    <div class="lens" data-testid="resume-card">
      <div class="lens-row">
        <span class="live-dot paused" />
        <div class="grow" style={{ fontWeight: 600 }}>
          {interrupted ? '中断されたセッション' : '一時停止中'}
        </div>
      </div>
      <div class="lens-mode" style={{ fontSize: '22px', marginTop: '8px' }}>
        {live.mode.name}
      </div>
      <div class="lens-sub">
        {live.lensOff ? 'グラス表示オフ・スマホマイク　' : ''}
        {fmtDateTime(live.startedAt, zone)} に開始
        {interrupted ? '。アプリが閉じられたため止まっています' : ''}
      </div>
      {!isCaptionsOnly(live.mode) ? (
        <div class="lens-sub">
          会話サポート {live.ai.showSupport ? 'オン' : 'オフ'}　議事録 {live.ai.showMinutes ? 'オン' : 'オフ'}
        </div>
      ) : null}
      <div style={{ display: 'flex', gap: '10px', marginTop: '14px' }}>
        <ion-button
          style={{ flex: 1 }}
          data-testid="resume"
          onClick={async () => {
            try {
              await env.controller.resume()
              env.nav.push(<LivePage />)
            } catch (e) {
              env.overlays.toast(errorText(e, env), 'danger')
            }
          }}
        >
          <ion-icon slot="start" name="play-outline" />
          再開
        </ion-button>
        <ion-button style={{ flex: 1 }} color="medium" fill="outline" data-testid="resume-end" onClick={end}>
          終了
        </ion-button>
      </div>
    </div>
  )
}

function useTranslating() {
  const { translate } = useEnv()
  const [translating, setTranslating] = useState(false)
  useLayoutEffect(() => {
    if (!translate) return
    const sync = () => {
      const state = translate.getTranslateState()
      setTranslating(state.running || state.busy || state.closeError)
    }
    sync()
    return translate.subscribe(sync)
  }, [translate])
  return translating
}

function SpeakerRecapLink({ id }: { id: string }) {
  const { store, nav } = useEnv()
  const [pending, set] = useState(false)
  useEffect(() => {
    const watch = liveQuery(async () => {
      try {
        return !!(await store.db.sessions.get(id))?.speakerRecapPending
      } catch {
        return false
      }
    }).subscribe({ next: set, error: () => set(false) })
    return () => watch.unsubscribe()
  }, [store, id])
  if (!pending) return null
  return (
    <ion-list inset={true}>
      <ion-item
        button={true}
        data-testid="speaker-recap-link"
        detail={true}
        onClick={() => nav.push(<SessionDetailPage id={id} />)}
      >
        <ion-label class="ion-text-wrap">
          話者を変更した会話の要約を作成<p>会話の詳細で送信先と利用回数を確認できます。</p>
        </ion-label>
      </ion-item>
    </ion-list>
  )
}

function ModeSuggestion({ id, close }: { id: string; close: () => void }) {
  const env = useEnv()
  const { modes, settings } = useData()
  const translating = useTranslating()
  const [candidate, setCandidate] = useState<string>()
  const db = env.store.db
  useEffect(() => {
    const sub = liveQuery(() => suggestedMode(db, id)).subscribe({
      next: (value) => setCandidate(value),
      error: () => setCandidate(undefined),
    })
    return () => sub.unsubscribe()
  }, [db, id])
  const fit = suggestedPreset(candidate, modes)
  if (translating || !fit || fit.id === settings.activeModeId) return null
  const mode = modes.find((m) => m.id === fit.id)
  if (!mode) return null
  return (
    <ion-list inset={true} data-testid="mode-suggestion">
      <ion-item>
        <ion-label class="ion-text-wrap">
          <h2>次回は「{mode.name}」がおすすめです</h2>
          <p>{fit.reason}</p>
        </ion-label>
      </ion-item>
      <ion-button fill="clear" data-testid="preview-mode" onClick={() => openStartSheet(env, mode.id)}>
        「{mode.name}」の開始画面を開く
      </ion-button>
      <ion-button fill="clear" onClick={close}>
        提案を閉じる
      </ion-button>
    </ion-list>
  )
}

export function HomePage() {
  const today = useToday()
  const translating = useTranslating()
  const [dismissedMode, dismissMode] = useState<string>()
  const [dismissed, dismiss] = useState<string>()
  const { sessions } = useData()
  const env = useEnv()
  const { settings, modes, pendingMic, pendingAI, pendingLens } = useData()
  const state = useController()
  const { live } = state
  const mode = modes.find((m) => m.id === settings.activeModeId) ?? modes[0] ?? CAPTIONS_ONLY
  const showUpdate = settings.onboarded && settings.lastSeenVersion !== env.version
  const issues = conversationSetupMessages(
    settings,
    live && isCaptionsOnly(live.mode) ? null : conversationUse(live?.ai ?? settings.display),
  )
  const busy = live !== null || !!state.reading || !!state.asking
  const saved = state.lastSavedId

  return (
    <Page title="ホーム" large={true}>
      {!busy && <StartNotices mode={mode} />}
      {!busy && mode.namedLookup && settings.search.enabled && settings.display.showSupport && (
        <WarnCard>
          企業名・人名を自動で検索先に送ります。
          {settings.search.portraits && '写真の取得時は記事名と画像名をWikimediaにも送ります。'}
          プライベート・保存しない会話も対象です。
        </WarnCard>
      )}
      {!busy && mode.quickActions.some(isAnswerLast) && settings.search.enabled && settings.display.showSupport && (
        <WarnCard>「回答」でウェブ検索を使う場合があります。プライベート・保存しない会話も対象です。</WarnCard>
      )}
      {!settings.localSpeech && settings.fallbackSpeech && (
        <Hint>
          切断時は端末内（{localLanguages[settings.fallbackSpeech]}）で認識し、再接続後に音声送信を再開します。
        </Hint>
      )}
      {settings.localSpeech && (
        <Hint>音声は端末内で認識します（{localLanguages[settings.localSpeech]}）。AI機能には文字が送られます。</Hint>
      )}
      {settings.privateMode ? (
        <WarnCard>プライベートモード　新しい会話は保存されず、復元できません。</WarnCard>
      ) : (
        <StorageWarning />
      )}
      {!busy && saved && !settings.privateMode && <SpeakerRecapLink key={saved} id={saved} />}
      {!busy && saved && dismissed !== saved && sessions?.some((s) => s.id === saved) && (
        <ion-list inset={true} data-testid="participant-prompt">
          <ion-item>保存した会話には誰が参加しましたか？　後から「会話」でも編集できます。</ion-item>
          <ion-button
            fill="clear"
            onClick={() => {
              dismiss(saved)
              env.nav.push(<TranscriptEditor id={saved} />)
            }}
          >
            参加者を入力
          </ion-button>
          <ion-button fill="clear" data-testid="dismiss-participants" onClick={() => dismiss(saved)}>
            閉じる
          </ion-button>
        </ion-list>
      )}
      {!busy &&
        saved &&
        dismissedMode !== saved &&
        state.selfCheck?.done !== false &&
        !state.selfCheckStopping &&
        !state.micCloseError &&
        !settings.privateMode &&
        settings.display.showSupport &&
        sessions?.some((s) => s.id === saved) && (
          <ModeSuggestion key={saved} id={saved} close={() => dismissMode(saved)} />
        )}
      {showUpdate ? (
        <div class="update-note" data-testid="update-note">
          <span>バージョン {env.version} に更新しました</span>
          <ion-button
            size="small"
            fill="clear"
            aria-label="閉じる"
            onClick={() => void env.store.update((s) => ({ ...s, lastSeenVersion: env.version }))}
          >
            閉じる
          </ion-button>
        </div>
      ) : null}
      {state.asking && (
        <ion-button expand="block" data-testid="ask-close" onClick={() => env.controller.closeAsk?.()}>
          グラスの質問・指示を終了
        </ion-button>
      )}
      {state.reading && (
        <ion-button data-testid="reader-close" expand="block" onClick={() => env.controller.closeReader?.()}>
          グラスの閲覧を終了
        </ion-button>
      )}
      {canRetryClose(state) ? <MicCloseCard /> : null}
      {live ? <SaveWarning live={live} /> : null}
      {live?.minutesBlocked ? <MinutesWarning /> : null}
      {live && (live.phase === 'paused' || live.phase === 'interrupted') ? <ResumeCard live={live} /> : null}
      {live && (live.phase === 'live' || live.phase === 'starting') ? <LiveBanner live={live} /> : null}
      {busy ? null : (
        <>
          <button
            type="button"
            class="lens lens-button"
            data-testid="mode-lens"
            disabled={!!pendingLens || !!pendingAI || !!pendingMic}
            onClick={() => openStartSheet(env, mode.id)}
          >
            <div class="lens-sub" style={{ marginTop: 0 }}>
              {mode.category ? `${mode.category}のモード` : 'モード'}
            </div>
            <div class="lens-mode">{mode.name}</div>
            <div class="lens-sub">
              {settings.hub.style === 'modes'
                ? 'グラスをタップしても、このモードで始まります'
                : 'ここをタップしてモードを選択'}
            </div>
          </button>
          <div class="start-wrap">
            <ion-button
              expand="block"
              disabled={!!pendingLens || !!pendingAI || !!pendingMic}
              data-testid="home-start"
              onClick={() => openStartSheet(env)}
            >
              開始
            </ion-button>
          </div>
        </>
      )}
      <ion-list inset={true}>
        <ion-item>
          <ion-label>{live?.lensOff ? '次回のマイク' : 'マイク'}</ion-label>
          <div slot="end" style={{ width: '150px' }}>
            <MicSegment
              value={pendingMic ?? (live?.lensOff ? settings.mic : (live?.mic ?? settings.mic))}
              disabled={!!pendingLens || !!pendingAI || !!pendingMic}
              onChange={(mic) => void switchMic(env, mic)}
            />
          </div>
        </ion-item>
        <ion-item
          button={!busy}
          detail={false}
          disabled={busy || !!pendingLens || !!pendingAI || !!pendingMic}
          data-testid="captions-shortcut"
          onClick={() => void startFromPhone(env, CAPTIONS_ONLY_ID, settings.mic)}
        >
          <ion-icon slot="start" name="text-outline" color="primary" />
          <ion-label>
            字幕のみで開始
            {settings.lensOff && <p>グラス表示オフ・スマホマイク</p>}
            <p>AIを使わず字幕だけを表示します。記録は残りません</p>
          </ion-label>
        </ion-item>
        <ion-item
          button={true}
          detail={true}
          disabled={busy}
          data-testid="presentation-shortcut"
          onClick={() => {
            if (!busy) env.nav.push(<PresentationPage />)
          }}
        >
          <ion-icon slot="start" name="document-text-outline" color="primary" />
          <ion-label>
            発表<p>台本を準備してグラスで読む</p>
          </ion-label>
        </ion-item>
      </ion-list>
      {!busy && env.agenda && <MeetingBrief agenda={env.agenda} />}
      {!busy && <HomeBrief key={today} today={today} />}
      <ion-list inset={true}>
        {!busy && (
          <ion-item
            button={true}
            detail={true}
            data-testid="weekly-review"
            onClick={() => env.nav.push(<WeeklyReview />)}
          >
            <ion-label class="ion-text-wrap">
              <h2>7日間の振り返り</h2>
              <p>直近7日間の話題と、未完了・期限切れのやること</p>
            </ion-label>
          </ion-item>
        )}
        <HubLink />
        <ion-item button detail data-testid="terminal" onClick={() => env.nav.push(<TerminalPage />)}>
          <ion-label class="ion-text-wrap">
            ターミナル<p>エージェントに指示を送る</p>
          </ion-label>
        </ion-item>
        <ion-item button={true} detail={true} data-testid="tasks" onClick={() => env.nav.push(<TasksPage />)}>
          やること
        </ion-item>
      </ion-list>
      {!busy &&
        !translating &&
        state.selfCheck?.done !== false &&
        !state.selfCheckStopping &&
        !state.micCloseError &&
        settings.onboarded &&
        settings.firstDay && <FirstDay />}
      {issues.length > 0 ? (
        <WarnCard
          action={
            <ion-button size="small" fill="clear" onClick={() => env.nav.selectTab('settings')}>
              設定を開く
            </ion-button>
          }
        >
          {setupMessages(issues)}
        </WarnCard>
      ) : null}
    </Page>
  )
}
