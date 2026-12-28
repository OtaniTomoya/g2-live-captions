import { useMemo, useRef, useState } from 'preact/hooks'
import { activeLlm, activeStt, type LlmRecord, newLlmRecord, newSttRecord, recordChip, type SttRecord } from '../config'
import { localDay } from '../db'
import { LLM_PRESETS, sttPresets } from '../providers'
import { evValue, Hint } from './common'
import { Discovery, SetupRecap } from './discovery'
import { type Env, errorText, useData, useEnv } from './env'
import { ProviderForm } from './providers-ui'
import { SelfCheckBody } from './selfcheck'

/** Onboarding (SPEC §11, I-114; own-keys path only): intro → AI key → STT key → 動作チェック → ways to ask. */

const STEPS = ['はじめに', 'AI', '音声認識', '動作チェック', '使い方'] as const

export function Onboarding({ close }: { close: () => void }) {
  const env = useEnv()
  const { settings } = useData()
  const [step, setStep] = useState(0)
  const [presetId, setPresetId] = useState(activeLlm(settings)?.presetId ?? 'openai')
  const llm = settings.llmProviders.find((r) => r.presetId === presetId)
  const fresh = useMemo(() => newLlmRecord(presetId, `llm-${presetId}-${Date.now().toString(36)}`), [presetId])
  const llmDraft: LlmRecord = llm ?? fresh
  const selected = activeStt(settings)
  const [speechPreset, setSpeechPreset] = useState(
    () => sttPresets().find((p) => p.id === selected?.presetId)?.id ?? 'deepgram',
  )
  const stt =
    selected?.presetId === speechPreset ? selected : settings.sttProviders.find((r) => r.presetId === speechPreset)
  const freshStt = useMemo(
    () => newSttRecord(speechPreset, `stt-${speechPreset}-${Date.now().toString(36)}`),
    [speechPreset],
  )
  const sttDraft: SttRecord = stt ?? freshStt
  const llmOk = llm !== undefined && recordChip(llm, 'llm') === '接続済み'
  const sttOk = stt !== undefined && stt.id === settings.activeSttId && recordChip(stt, 'stt') === '接続済み'

  const [seen, visit] = useState<number[]>([])
  const finishing = useRef(false)
  const finish = async () => {
    if (finishing.current) return
    finishing.current = true
    try {
      await env.store.update((s) => ({
        ...s,
        onboarded: true,
        firstDay: localDay(Date.now()),
        lastSeenVersion: env.version,
      }))
      close()
    } catch (e) {
      finishing.current = false
      env.overlays.toast(errorText(e, env), 'danger')
    }
  }

  const next = () => setStep((n) => Math.min(STEPS.length - 1, n + 1))
  const footer = (canNext: boolean, label = '次へ', skip = true) => (
    <div class="ion-padding" style={{ display: 'flex', gap: '10px' }}>
      {skip ? (
        <ion-button style={{ flex: 1 }} fill="clear" color="medium" onClick={next} data-testid="ob-skip">
          あとで
        </ion-button>
      ) : null}
      <ion-button style={{ flex: 1 }} disabled={!canNext} onClick={next} data-testid="ob-next">
        {label}
      </ion-button>
    </div>
  )

  return (
    <>
      <ion-header>
        <ion-toolbar>
          {step > 0 ? (
            <ion-buttons slot="start">
              <ion-button onClick={() => setStep((n) => n - 1)}>戻る</ion-button>
            </ion-buttons>
          ) : null}
          <ion-title>{STEPS[step]}</ion-title>
          <ion-buttons slot="end">
            <ion-button onClick={finish} data-testid="ob-close">
              閉じる
            </ion-button>
          </ion-buttons>
        </ion-toolbar>
      </ion-header>
      <ion-content key={step} color="light" data-step={step}>
        {step === 0 ? (
          <div class="ob">
            <div class="lens" style={{ margin: '0 0 20px' }}>
              <div class="lens-sub" style={{ marginTop: 0 }}>
                ［回答］
              </div>
              <div class="lens-cue" style={{ marginTop: '4px' }}>
                前回の会議では前年比12%増と共有されています。
              </div>
            </div>
            <h1>会話の字幕とヒントを、グラスに</h1>
            <p>話している内容を字幕にして、必要なときだけAIが短いヒントを出します。</p>
            <p>
              外部サービスには自分で用意したAPIキーを使います。字幕だけなら設定の「音声認識」で端末内のモデルを選ぶとキーなしで使えます。キーはこのスマホの中だけに保存されます。録音の前に、周囲の人に音声の送信と保存について説明し、同意を得てください。
            </p>
            <Discovery onRead={(i) => visit((old) => (old.includes(i) ? old : [...old, i]))} />
            <ion-button expand="block" onClick={next} data-testid="ob-start">
              はじめる
            </ion-button>
          </div>
        ) : null}
        {step === 1 ? (
          <>
            <Hint>ヒントを作るAIを選び、モデル名とキーを入力して保存します。</Hint>
            <ion-list inset={true}>
              <ion-item>
                <ion-select
                  label="サービス"
                  interface="popover"
                  value={presetId}
                  data-testid="ob-preset"
                  onionChange={(e: Event) => setPresetId(evValue(e))}
                >
                  {LLM_PRESETS.map((p) => (
                    <ion-select-option key={p.id} value={p.id}>
                      {p.name}
                    </ion-select-option>
                  ))}
                </ion-select>
              </ion-item>
            </ion-list>
            <ProviderForm
              key={llmDraft.id}
              kind="llm"
              record={llmDraft}
              existing={llm !== undefined}
              compact={true}
              onSaved={(r) => void selectIfNeeded(env, r.id)}
            />
            {footer(llmOk)}
          </>
        ) : null}
        {step === 2 ? (
          <>
            <ion-list inset={true}>
              <ion-item>
                <ion-select
                  label="音声認識サービス"
                  data-testid="ob-stt"
                  interface="popover"
                  value={speechPreset}
                  onionChange={(e: Event) => setSpeechPreset(evValue(e))}
                >
                  {sttPresets().map((p) => (
                    <ion-select-option key={p.id} value={p.id}>
                      {p.name}
                    </ion-select-option>
                  ))}
                </ion-select>
              </ion-item>
            </ion-list>
            <Hint>
              音声認識（{sttPresets().find((p) => p.id === sttDraft.presetId)?.name}）
              {settings.localSpeech
                ? 'は外部の音声認識に戻したときに使います。現在は端末内で認識します。'
                : 'のキーを入力して保存すると、このサービスを使います。'}
            </Hint>
            <ProviderForm key={sttDraft.id} kind="stt" record={sttDraft} existing={stt !== undefined} compact={true} />
            {footer(!!settings.localSpeech || sttOk)}
          </>
        ) : null}
        {step === 3 ? (
          <>
            <Hint>グラスを接続した状態で実行してください。</Hint>
            <SelfCheckBody />
            {footer(true)}
          </>
        ) : null}
        {step === 4 ? (
          <div class="ob">
            <SetupRecap seen={seen} />
            <h1>ヒントの出し方は3つ</h1>
            <ul class="ways">
              <li>
                <b>声に出して聞いて、少し待つ</b>
                質問が終わると、答えがグラスに出ます。
              </li>
              <li>
                <b>グラスで上にスクロール</b>
                メニューの「直前の質問に答える」を選びます。
              </li>
              <li>
                <b>スマホのクイック操作</b>
                セッション画面のボタンから、いつでも頼めます。
              </li>
            </ul>
            <ion-button expand="block" onClick={finish} data-testid="ob-finish">
              はじめる
            </ion-button>
          </div>
        ) : null}
        {step > 0 && step < 4 ? (
          <div class="hint ob-steps" style={{ textAlign: 'center' }}>
            {step} / {STEPS.length - 2}
          </div>
        ) : null}
      </ion-content>
    </>
  )
}

async function selectIfNeeded(env: Env, id: string): Promise<void> {
  await env.store.update((s) => ({ ...s, activeLlmId: id }))
}

export function openOnboarding(env: Env): void {
  let h: { dismiss(): void } | null = null
  h = env.overlays.present(<Onboarding close={() => h?.dismiss()} />)
}
