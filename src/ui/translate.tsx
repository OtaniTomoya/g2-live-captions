import { render } from 'preact'
import { useEffect, useReducer } from 'preact/hooks'
import { activeLlm, activeStt, recordChip, validateSettings } from '../config'
import type { Pair } from '../translate/engine'
import { PAIR_NOTE } from '../translate/engine'
import { shownIndex } from '../translate/lens'
import { Hint, Page, RecordChip, WarnCard } from './common'
import type { AppController } from './controller'
import {
  type Env,
  EnvProvider,
  errorText,
  type Overlays,
  type TranslateApi,
  useData,
  useEnv,
  useTranslate,
} from './env'
import { MicSegment } from './home'
import { createTabNav, type TabNav } from './nav'
import { ProviderListPage } from './providers-ui'
import { AboutPage, AppearancePage, CapsPage } from './settings'
import type { AppStore } from './store'

/** Translation build phone UI (SPEC §16.3): tabs 翻訳 / 設定. */

const DIRECTION_LABEL = { 'ja-en': '日→英', 'x-ja': '→日' } as const

function pairTranslation(p: Pair): { text: string; muted: boolean } {
  if (p.state === 'failed') return { text: p.note || PAIR_NOTE.failed, muted: true }
  if (p.translation === '')
    return { text: p.state === 'cancelled' ? p.note || '（停止しました）' : '翻訳中…', muted: true }
  return { text: p.translation, muted: false }
}

export function TranslatePage() {
  const env = useEnv()
  const { settings } = useData()
  const { api, state } = useTranslate()
  const issues = validateSettings(settings, true)
  const llm = activeLlm(settings)
  const stt = activeStt(settings)
  const pairs = state.pairs
  const shown = pairs[shownIndex(pairs)]
  const live = [state.pendingSource, state.partial].filter((t) => t.trim() !== '').join(' ')
  const sev = state.statusSeverity

  const toggle = async () => {
    try {
      if (state.running) await api.stop()
      else await api.start('phone')
    } catch (e) {
      env.overlays.toast(errorText(e, env), 'danger')
    }
  }

  return (
    <Page title="翻訳" large={true}>
      <div class="lens" data-testid="tr-lens">
        <div class="lens-row">
          {state.running ? <span class="live-dot" /> : null}
          <div class={`lens-status grow ${sev ?? ''}`} data-testid="tr-status">
            {state.statusLine || (state.running ? '翻訳中' : '停止中')}
          </div>
          <span class="lens-clock">{state.mic === 'glasses' ? 'グラスのマイク' : 'スマホのマイク'}</span>
        </div>
        {shown ? (
          <div class="tr-shown" data-testid="tr-shown">
            <div class="lens-sub">{shown.source}</div>
            <div class="tr-big">{pairTranslation(shown).text}</div>
          </div>
        ) : (
          <div class="lens-sub" style={{ marginTop: '10px' }}>
            外国語は日本語に、日本語は英語に翻訳してグラスに出します。
          </div>
        )}
        {live ? (
          <div class="lens-sub tr-live" data-testid="tr-live">
            {live}
          </div>
        ) : null}
      </div>
      {!state.bridge ? (
        <WarnCard>Evenアプリの中で開くと、グラスとマイクが使えます。</WarnCard>
      ) : issues.length > 0 ? (
        <WarnCard
          action={
            <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
              <ion-button
                size="small"
                fill="clear"
                data-testid="tr-setup-llm"
                onClick={() => env.nav.push(<ProviderListPage kind="llm" />)}
              >
                AIを設定
              </ion-button>
              <ion-button
                size="small"
                fill="clear"
                data-testid="tr-setup-stt"
                onClick={() => env.nav.push(<ProviderListPage kind="stt" />)}
              >
                音声認識を設定
              </ion-button>
            </div>
          }
        >
          {issues[0]?.message ?? '設定が未完了です'}
        </WarnCard>
      ) : null}
      <div class="start-wrap">
        <ion-button
          expand="block"
          color={state.running ? 'danger' : 'primary'}
          disabled={state.busy || (!state.running && (issues.length > 0 || !state.bridge))}
          onClick={toggle}
          data-testid="tr-toggle"
        >
          {state.busy ? <ion-spinner name="crescent" /> : state.running ? '翻訳を停止' : '翻訳を開始'}
        </ion-button>
      </div>
      <ion-list inset={true}>
        <ion-list-header>
          <ion-label>マイク</ion-label>
        </ion-list-header>
        <ion-item lines="none">
          <MicSegment
            value={state.mic}
            onChange={(mic) => {
              void env.store
                .update((s) => ({ ...s, mic }))
                .catch((e) => env.overlays.toast(errorText(e, env), 'danger'))
              void api.setMic(mic).catch((e) => env.overlays.toast(errorText(e, env), 'danger'))
            }}
          />
        </ion-item>
        {state.running && sev === 'error' ? (
          <ion-item button={true} detail={false} onClick={() => void api.retryStt()} data-testid="tr-retry">
            <ion-label color="primary">音声認識に再接続</ion-label>
          </ion-item>
        ) : null}
      </ion-list>
      <Hint>
        グラスでは
        ・（タップ）で開始、‥（ダブルタップ）で停止、長押しで音声認識に再接続します。翻訳の内容は保存しません。
      </Hint>
      {pairs.length > 0 ? (
        <ion-list inset={true} data-testid="tr-pairs">
          <ion-list-header>
            <ion-label>翻訳（新しい順）</ion-label>
          </ion-list-header>
          {[...pairs].reverse().map((p) => {
            const t = pairTranslation(p)
            return (
              <ion-item key={p.id} data-pair={p.id}>
                <ion-label class="ion-text-wrap">
                  <div class="tr-src">
                    <span class="cue-label">{DIRECTION_LABEL[p.direction]}</span>
                    {p.source}
                  </div>
                  <div class={t.muted ? 'tr-text muted' : 'tr-text'}>{t.text}</div>
                </ion-label>
              </ion-item>
            )
          })}
        </ion-list>
      ) : null}
      <Hint>
        今日のAI呼び出し {state.todayCalls} / {settings.caps.dailyCalls}回
        {llm ? `　AI: ${llm.label}${llm.model ? `（${llm.model}）` : ''}` : ''}
        {stt ? `　音声認識: ${stt.label}` : ''}
      </Hint>
    </Page>
  )
}

export function TranslateSettingsPage() {
  const env = useEnv()
  const { settings } = useData()
  const llm = activeLlm(settings)
  const stt = activeStt(settings)
  const go = (page: preact.VNode) => () => env.nav.push(page)
  const ready =
    (llm && recordChip(llm, 'llm') === '接続済み' ? 1 : 0) + (stt && recordChip(stt, 'stt') === '接続済み' ? 1 : 0)
  return (
    <Page title="設定" large={true}>
      <ion-list inset={true}>
        <ion-list-header>
          <ion-label>接続</ion-label>
        </ion-list-header>
        <ion-item button={true} detail={true} onClick={go(<ProviderListPage kind="llm" />)} data-testid="nav-llm">
          <ion-icon slot="start" name="sparkles-outline" color="primary" />
          <ion-label>
            AI
            <p>{llm ? `${llm.label}${llm.model ? `　${llm.model}` : ''}` : '未選択'}</p>
          </ion-label>
          {llm ? <RecordChip record={llm} kind="llm" /> : null}
        </ion-item>
        <ion-item button={true} detail={true} onClick={go(<ProviderListPage kind="stt" />)} data-testid="nav-stt">
          <ion-icon slot="start" name="mic-outline" color="primary" />
          <ion-label>
            音声認識
            <p>
              {stt ? stt.label : '未選択'}　マイク: {settings.mic === 'glasses' ? 'グラス' : 'スマホ'}
            </p>
          </ion-label>
          {stt ? <RecordChip record={stt} kind="stt" /> : null}
        </ion-item>
      </ion-list>
      <Hint>
        {ready === 2
          ? 'AIと音声認識の準備ができています。'
          : 'AIと音声認識の両方に、接続先・モデル・APIキーを入れて「接続テスト」を押してください。'}
        翻訳では、音声認識の言語設定にかかわらず常に「自動（多言語）」で認識します。
      </Hint>
      <ion-list inset={true}>
        <ion-item button={true} detail={true} onClick={go(<CapsPage />)} data-testid="nav-caps">
          <ion-label>費用上限</ion-label>
          <ion-note slot="end">1日{settings.caps.dailyCalls}回</ion-note>
        </ion-item>
        <ion-item button={true} detail={true} onClick={go(<AppearancePage />)} data-testid="nav-appearance">
          <ion-label>外観</ion-label>
        </ion-item>
        <ion-item button={true} detail={true} onClick={go(<AboutPage />)} data-testid="nav-about">
          <ion-label>このアプリについて</ion-label>
        </ion-item>
      </ion-list>
      <Hint>
        この版は翻訳だけを先に使えるようにしたものです。翻訳1回ごとにAIを1回呼び出します（1日の上限は費用上限で変えられます）。
      </Hint>
    </Page>
  )
}

const TABS = [
  { tab: 'home', label: '翻訳', icon: 'chatbubbles-outline' },
  { tab: 'settings', label: '設定', icon: 'settings-outline' },
] as const

const ROOTS = { home: <TranslatePage />, settings: <TranslateSettingsPage /> } as const

function Shell({
  nav,
  applyAppearance,
}: {
  nav: TabNav
  applyAppearance?: ((p: 'light' | 'dark' | 'auto') => void) | undefined
}) {
  const { settings } = useData()
  const [, bump] = useReducer((n: number) => n + 1, 0)
  useEffect(() => nav.subscribe(() => bump(undefined)), [nav])
  useEffect(() => {
    applyAppearance?.(settings.appearance)
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    if (!mq || settings.appearance !== 'auto') return
    const on = () => applyAppearance?.('auto')
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [settings.appearance])
  const ionic = typeof customElements !== 'undefined' && customElements.get('ion-tabs') !== undefined
  const current = nav.current()
  return (
    <ion-app>
      <ion-tabs
        ref={(el: HTMLElement | null) => el && nav.attachTabs(el)}
        onionTabsDidChange={(e: Event) => {
          const t = (e as CustomEvent<{ tab?: string }>).detail?.tab
          if ((t === 'home' || t === 'settings') && t !== nav.current()) nav.onTabChange(t)
        }}
      >
        {TABS.map(({ tab }) => (
          <ion-tab tab={tab} key={tab} hidden={ionic ? undefined : current !== tab} data-tab={tab}>
            <ion-nav
              ref={(el: HTMLElement | null) => {
                if (el && !el.dataset.attached) {
                  el.dataset.attached = '1'
                  nav.attach(tab, el, ROOTS[tab])
                }
              }}
            />
          </ion-tab>
        ))}
        <ion-tab-bar slot="bottom" selectedTab={current}>
          {TABS.map(({ tab, label, icon }) => (
            <ion-tab-button
              tab={tab}
              key={tab}
              data-tab-button={tab}
              onClick={ionic ? undefined : () => nav.selectTab(tab)}
            >
              <ion-icon name={icon} />
              <ion-label>{label}</ion-label>
            </ion-tab-button>
          ))}
        </ion-tab-bar>
      </ion-tabs>
    </ion-app>
  )
}

export interface TranslateAppDeps {
  store: AppStore
  controller: AppController & TranslateApi
  overlays: (getEnv: () => Env) => Overlays
  version: string
  applyAppearance?: (pref: 'light' | 'dark' | 'auto') => void
}

export function mountTranslateApp(root: HTMLElement, deps: TranslateAppDeps): Env {
  let env: Env | null = null
  const getEnv = () => {
    if (!env) throw new Error('env not ready')
    return env
  }
  const nav = createTabNav(getEnv)
  env = {
    store: deps.store,
    controller: deps.controller,
    translate: deps.controller,
    overlays: deps.overlays(getEnv),
    nav,
    version: deps.version,
  }
  render(
    <EnvProvider env={env}>
      <Shell nav={nav} applyAppearance={deps.applyAppearance} />
    </EnvProvider>,
    root,
  )
  return env
}
