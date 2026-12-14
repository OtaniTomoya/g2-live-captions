import { useEffect, useState } from 'preact/hooks'
import { type MicSource, validateSettings } from '../config'
import { CAPTIONS_ONLY, CAPTIONS_ONLY_ID, isCaptionsOnly, type Mode } from '../modes'
import { evValue, Page, WarnCard } from './common'
import type { LiveSession } from './controller'
import { type Env, errorText, useController, useData, useEnv } from './env'
import { fmtClock, fmtDateTime } from './format'
import { LivePage } from './live'

/** ホーム (SPEC §11, I-098a/c, I-099, I-134a). */

export function allModes(modes: readonly Mode[]): Mode[] {
  return [...modes, CAPTIONS_ONLY]
}

/** Groups by category in list order (I-092); empty category → その他; 字幕のみ last. */
export function groupModes(modes: readonly Mode[]): { category: string; modes: Mode[] }[] {
  const out: { category: string; modes: Mode[] }[] = []
  for (const m of modes) {
    const cat = isCaptionsOnly(m) ? '字幕' : m.category || 'その他'
    const g = out.find((x) => x.category === cat)
    if (g) g.modes.push(m)
    else out.push({ category: cat, modes: [m] })
  }
  return out
}

export function MicSegment({ value, onChange }: { value: MicSource; onChange: (v: MicSource) => void }) {
  return (
    <ion-segment
      value={value}
      data-testid="mic-segment"
      onionChange={(e: Event) => {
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

/** Starts a session, saving the chosen mode / prep note / mic first; opens the live view. */
export async function startFromPhone(env: Env, modeId: string, prepNote: string, mic: MicSource): Promise<boolean> {
  const { store, controller, nav, overlays } = env
  try {
    const mode = store.get().modes.find((m) => m.id === modeId)
    if (mode && mode.prepNote !== prepNote) await store.saveMode({ ...mode, prepNote })
    const s = store.get().settings
    if (s.mic !== mic || (s.activeModeId !== modeId && !isCaptionsOnly({ id: modeId })))
      await store.update((x) => ({ ...x, mic, activeModeId: isCaptionsOnly({ id: modeId }) ? x.activeModeId : modeId }))
    await controller.startSession({ modeId, prepNote: isCaptionsOnly({ id: modeId }) ? '' : prepNote, mic })
  } catch (e) {
    overlays.toast(errorText(e, env), 'danger')
    return false
  }
  nav.selectTab('home')
  nav.popToRoot()
  nav.push(<LivePage />)
  return true
}

export function StartSheet({ close, initialModeId }: { close: () => void; initialModeId?: string }) {
  const env = useEnv()
  const { settings, modes } = useData()
  const list = allModes(modes)
  const [modeId, setModeId] = useState(
    initialModeId ?? (list.some((m) => m.id === settings.activeModeId) ? settings.activeModeId : (list[0]?.id ?? '')),
  )
  const mode = list.find((m) => m.id === modeId)
  const [prep, setPrep] = useState(mode?.prepNote ?? '')
  const [mic, setMic] = useState<MicSource>(settings.mic)
  const [busy, setBusy] = useState(false)
  const captions = isCaptionsOnly({ id: modeId })
  const issues = validateSettings(settings, !captions)

  const pick = (id: string) => {
    setModeId(id)
    setPrep(list.find((m) => m.id === id)?.prepNote ?? '')
  }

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
        <ion-radio-group value={modeId} onionChange={(e: Event) => pick(evValue(e))} data-testid="start-modes">
          {groupModes(list).map((g) => (
            <ion-list inset={true} key={g.category}>
              <ion-list-header>
                <ion-label>{g.category}</ion-label>
              </ion-list-header>
              {g.modes.map((m) => (
                <ion-item key={m.id}>
                  <ion-radio value={m.id} justify="space-between" data-mode={m.id}>
                    {m.name}
                  </ion-radio>
                </ion-item>
              ))}
            </ion-list>
          ))}
        </ion-radio-group>
        {captions ? null : (
          <ion-list inset={true}>
            <ion-item>
              <ion-textarea
                label="準備メモ"
                labelPlacement="stacked"
                placeholder="議題、相手の名前、確認したいことなど"
                autoGrow={true}
                maxlength={4000}
                value={prep}
                data-testid="start-prep"
                onionInput={(e: Event) => setPrep(evValue(e))}
              />
            </ion-item>
          </ion-list>
        )}
        <ion-list inset={true}>
          <ion-list-header>
            <ion-label>マイク</ion-label>
          </ion-list-header>
          <ion-item lines="none">
            <MicSegment value={mic} onChange={setMic} />
          </ion-item>
        </ion-list>
        {issues.length > 0 ? (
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
            {issues[0]?.message}
          </WarnCard>
        ) : null}
        <div class="ion-padding">
          <ion-button
            expand="block"
            data-testid="start-go"
            disabled={busy || issues.length > 0 || !modeId}
            onClick={async () => {
              setBusy(true)
              const ok = await startFromPhone(env, modeId, prep, mic)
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
          <div style={{ fontWeight: 600 }}>{live.mode.name}　記録中</div>
          <div class="lens-status" style={{ fontSize: '13px' }}>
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
  const env = useEnv()
  const interrupted = live.phase === 'interrupted'
  const end = async () => {
    const ok = await env.overlays.confirm({
      header: 'セッションを終了しますか',
      message: live.persisted ? 'ここまでの内容は会話タブに保存されます。' : 'このモードの内容は保存されません。',
      confirm: '終了',
      destructive: true,
    })
    if (!ok) return
    try {
      await env.controller.end()
      await env.store.refreshSessions()
      env.overlays.toast(live.persisted ? '保存しました' : '終了しました')
    } catch (e) {
      env.overlays.toast(errorText(e, env), 'danger')
    }
  }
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
        {fmtDateTime(live.startedAt)} に開始
        {interrupted ? '。アプリが閉じられたため止まっています' : ''}
      </div>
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

export function HomePage() {
  const env = useEnv()
  const { settings, modes } = useData()
  const { live } = useController()
  const mode = modes.find((m) => m.id === settings.activeModeId) ?? modes[0] ?? CAPTIONS_ONLY
  const showUpdate = settings.onboarded && settings.lastSeenVersion !== env.version
  const issues = validateSettings(settings)
  const busy = live !== null
  const prepPreview = mode.prepNote.trim().split('\n')[0] ?? ''

  return (
    <Page title="ホーム" large={true}>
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
      {live && (live.phase === 'paused' || live.phase === 'interrupted') ? <ResumeCard live={live} /> : null}
      {live && (live.phase === 'live' || live.phase === 'starting') ? <LiveBanner live={live} /> : null}
      {busy ? null : (
        <>
          <button
            type="button"
            class="lens lens-button"
            data-testid="mode-lens"
            onClick={() => openStartSheet(env, mode.id)}
          >
            <div class="lens-sub" style={{ marginTop: 0 }}>
              {mode.category ? `${mode.category}のモード` : 'モード'}
            </div>
            <div class="lens-mode">{mode.name}</div>
            <div class="lens-sub">グラスをタップしても、このモードで始まります</div>
          </button>
          <div class="start-wrap">
            <ion-button expand="block" data-testid="home-start" onClick={() => openStartSheet(env)}>
              開始
            </ion-button>
          </div>
        </>
      )}
      <ion-list inset={true}>
        <ion-item button={!busy} detail={!busy} disabled={busy} onClick={() => openStartSheet(env, mode.id)}>
          <ion-label>準備メモ</ion-label>
          <ion-note slot="end" class="ion-text-wrap" style={{ maxWidth: '60%' }}>
            {prepPreview || 'なし'}
          </ion-note>
        </ion-item>
        <ion-item>
          <ion-label>マイク</ion-label>
          <div slot="end" style={{ width: '150px' }}>
            <MicSegment
              value={settings.mic}
              onChange={(mic) => {
                void env.store.update((s) => ({ ...s, mic }))
                if (live) void env.controller.setMic(mic)
              }}
            />
          </div>
        </ion-item>
        <ion-item
          button={!busy}
          detail={false}
          disabled={busy}
          data-testid="captions-shortcut"
          onClick={() => void startFromPhone(env, CAPTIONS_ONLY_ID, '', settings.mic)}
        >
          <ion-icon slot="start" name="text-outline" color="primary" />
          <ion-label>
            字幕のみで開始
            <p>AIを使わず字幕だけを表示します。記録は残りません</p>
          </ion-label>
        </ion-item>
      </ion-list>
      {issues.length > 0 ? (
        <WarnCard
          action={
            <ion-button size="small" fill="clear" onClick={() => env.nav.selectTab('settings')}>
              設定を開く
            </ion-button>
          }
        >
          AIのヒントを使うには設定が必要です：{issues[0]?.message}
        </WarnCard>
      ) : null}
    </Page>
  )
}
