import { activeStt, llmForUse, unsafeModelLabel, validateSettings } from '../config'
import type { Pair } from '../translate/engine'
import { PAIR_NOTE } from '../translate/engine'
import { shownIndex } from '../translate/lens'
import { Hint, micCloseWarning, Page, WarnCard } from './common'
import { errorText, useController, useData, useEnv, useTranslate } from './env'
import { MicSegment } from './home'
import { switchMic } from './live'
import { ProviderListPage } from './providers-ui'

/** 翻訳 tab (SPEC §16.3, §17.5). Settings live in the main 設定 tab. */

const DIRECTION_LABEL = { 'ja-en': '日→英', 'x-ja': '→日' } as const

function pairTranslation(p: Pair): { text: string; muted: boolean } {
  if (p.state === 'failed') return { text: p.note || PAIR_NOTE.failed, muted: true }
  if (p.translation === '')
    return { text: p.state === 'cancelled' ? p.note || '（停止しました）' : '翻訳中…', muted: true }
  return { text: p.translation, muted: false }
}

export function TranslatePage() {
  const env = useEnv()
  const { settings, pendingMic } = useData()
  const { api, state } = useTranslate()
  const { live: session } = useController()
  const nextMic = state.closeError || session?.lensOff
  const issues = validateSettings(settings, 'translate')
  const llm = llmForUse(settings, 'translate')
  const stt = activeStt(settings)
  const pairs = state.pairs
  const shown = pairs[shownIndex(pairs)]
  const live = [state.pendingSource, state.partial].filter((t) => t.trim() !== '').join(' ')
  const sev = state.statusSeverity

  const toggle = async () => {
    try {
      if (state.running) await api.stop()
      else if (!env.store.get().pendingMic) await api.start('phone')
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
      {state.stoppedByProvider ? (
        <WarnCard>
          <span data-testid="tr-blocked">
            {state.stoppedByProvider === 'auth'
              ? '翻訳用AIのキーとモデルの利用権限を確認してください。'
              : '翻訳用AIのサービスで利用枠や残高を確認してください。'}
            原文の表示は続きます。設定を変えずに試すには「翻訳を停止」を押して、もう一度開始してください。
          </span>
        </WarnCard>
      ) : null}
      {state.closeError ? (
        <WarnCard
          action={
            <ion-button
              size="small"
              fill="clear"
              data-testid="tr-retry-close"
              onClick={() => void api.stop().catch((e) => env.overlays.toast(errorText(e, env), 'danger'))}
            >
              再試行
            </ion-button>
          }
        >
          <span data-testid="tr-close-error">
            {micCloseWarning(state.mic)}
            「再試行」でマイクを閉じてから、翻訳や会話を始めてください。
          </span>
        </WarnCard>
      ) : null}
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
          disabled={
            state.busy || (!state.running && (!!pendingMic || state.closeError || issues.length > 0 || !state.bridge))
          }
          onClick={toggle}
          data-testid="tr-toggle"
        >
          {state.busy ? <ion-spinner name="crescent" /> : state.running ? '翻訳を停止' : '翻訳を開始'}
        </ion-button>
      </div>
      <ion-list inset={true}>
        <ion-list-header>
          <ion-label>{nextMic ? '次回のマイク' : 'マイク'}</ion-label>
        </ion-list-header>
        <ion-item lines="none">
          <MicSegment
            value={pendingMic ?? (nextMic ? settings.mic : state.mic)}
            disabled={state.busy || !!pendingMic}
            onChange={(mic) => void switchMic(env, mic)}
          />
        </ion-item>
        {state.running && state.sttError ? (
          <ion-item button={true} detail={false} onClick={() => void api.retryStt()} data-testid="tr-retry">
            <ion-label color="primary">音声認識に再接続</ion-label>
          </ion-item>
        ) : null}
      </ion-list>
      <Hint>
        グラスでは開始画面で ∨
        を押して「翻訳」を選び、・（タップ）で開始、‥（ダブルタップ）で停止、長押しで音声認識に再接続します。翻訳の内容は保存しません。会話セッション中や動作チェック中は翻訳を開始できません。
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
        今日のAI呼び出し {state.todayCalls === undefined ? '…' : (state.todayCalls ?? '確認できません')} /{' '}
        {settings.caps.dailyCalls}回
        {llm
          ? unsafeModelLabel(llm.label, settings) || unsafeModelLabel(llm.model, settings)
            ? '　AI設定を確認してください'
            : `　AI: ${llm.label}${llm.model ? `（${llm.model}）` : ''}`
          : ''}
        {!settings.localSpeech &&
          settings.fallbackSpeech &&
          '　切断時は端末内で指定言語を認識し、再接続後に音声送信を再開します。'}
        {settings.localSpeech
          ? '　音声認識は端末内で行います。選択した言語のみ認識し、翻訳用AIに文字を送ります。'
          : stt
            ? `　音声認識: ${unsafeModelLabel(stt.label, settings) ? '設定を確認してください' : stt.label}`
            : ''}
      </Hint>
    </Page>
  )
}
