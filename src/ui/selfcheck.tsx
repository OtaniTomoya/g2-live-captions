import { localLanguages } from '../config'
import { Hint, MicCloseCard, Page } from './common'
import { SELF_CHECK_LABEL, type SelfCheckStage } from './controller'
import { errorText, useController, useData, useEnv } from './env'

/** 動作チェック (SPEC §8, I-116): end-to-end check that stops at the first failing stage. */

function StageIcon({ s }: { s: SelfCheckStage }) {
  if (s.state === 'running' || s.state === 'stopping') return <ion-spinner slot="start" name="crescent" />
  const [name, color] =
    s.state === 'ok'
      ? ['checkmark-circle', 'success']
      : s.state === 'fail'
        ? ['close-circle', 'danger']
        : s.state === 'skipped'
          ? ['remove', 'medium']
          : ['ellipse-outline', 'medium']
  return <ion-icon slot="start" name={name} color={color} class="check-icon" />
}

export function SelfCheckBody() {
  const env = useEnv()
  const {
    settings: { display, localSpeech },
  } = useData()
  const { selfCheck, live, micCloseError } = useController()
  const running = selfCheck !== null && !selfCheck.done
  const stopping = selfCheck?.stages.some((s) => s.state === 'stopping')
  const listening = selfCheck?.stages.some((s) => (s.id === 'mic' || s.id === 'stt') && s.state === 'running') ?? false
  const failed = selfCheck?.stages.find((s) => s.state === 'fail')
  const allOk = selfCheck?.done === true && selfCheck.stages.every((s) => s.state === 'ok')

  const run = async () => {
    try {
      await env.controller.runSelfCheck()
    } catch (e) {
      env.overlays.toast(errorText(e, env), 'danger')
    }
  }

  return (
    <div data-testid="self-check">
      <Hint>
        設定、グラス、マイク、音声認識、AIを順に確かめます。途中で止まったら、表示される対処を試してください。会話サポートがオンならAIに1回だけ送信します。オフならAIへの送信を省きます。
      </Hint>
      {localSpeech && (
        <Hint>
          音声認識は端末内（{localLanguages[localSpeech]}）です。
          {display.showSupport && '認識した文字を会話サポート用AIに送ります。'}
        </Hint>
      )}
      {listening && selfCheck ? (
        <>
          <Hint>
            {localSpeech && localSpeech !== 'ja' ? '話す言語を確認してください。' : '次の言葉を声に出してください。'}
          </Hint>
          <div class="phrase" data-testid="phrase">
            {selfCheck.phrase}
          </div>
        </>
      ) : null}
      <ion-list inset={true}>
        {(
          selfCheck?.stages ??
          (['settings', 'glasses', 'mic', 'stt', 'llm'] as const).map(
            (id) => ({ id, state: 'pending', message: '', fix: '' }) as SelfCheckStage,
          )
        ).map((s) => (
          <ion-item key={s.id} data-stage={s.id} data-state={s.state}>
            <StageIcon s={s} />
            <ion-label class="ion-text-wrap">
              {SELF_CHECK_LABEL[s.id]}
              {s.message ? <p>{errorText(new Error(s.message), env)}</p> : null}
              {s.state === 'fail' && s.fix ? (
                <p style={{ color: 'var(--ion-color-danger)' }}>{errorText(new Error(s.fix), env)}</p>
              ) : null}
            </ion-label>
          </ion-item>
        ))}
      </ion-list>
      {selfCheck?.done && !failed && selfCheck.stages.some((s) => s.id === 'llm' && s.state === 'skipped') ? (
        <Hint>
          音声認識までの確認が終わりました。AIへの送信は省きました。
          {!display.showSupport && display.showMinutes
            ? '議事録用AIは「設定」→「AI」→「用途ごとのAI」→「要約」→「接続テスト」で確認できます。テストはAIの利用回数に1回分加わります。'
            : null}
        </Hint>
      ) : null}
      {allOk ? <Hint>すべて問題ありません。グラスでモードを選んでタップすると始まります。</Hint> : null}
      {failed ? <Hint>{SELF_CHECK_LABEL[failed.id]}で止まりました。対処のあと、もう一度実行してください。</Hint> : null}
      {micCloseError ? <MicCloseCard /> : null}
      {live ? <Hint>セッション中は実行できません。終了してから実行してください。</Hint> : null}
      <div class="ion-padding">
        {stopping ? null : running ? (
          <ion-button expand="block" fill="outline" onClick={() => env.controller.cancelSelfCheck()}>
            中止
          </ion-button>
        ) : (
          <ion-button expand="block" disabled={live !== null} onClick={run} data-testid="run-self-check">
            {selfCheck ? 'もう一度実行' : '動作チェックを実行'}
          </ion-button>
        )}
      </div>
    </div>
  )
}

export function SelfCheckPage() {
  return (
    <Page title="動作チェック" back={true}>
      <SelfCheckBody />
    </Page>
  )
}
