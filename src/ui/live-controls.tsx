import { useRef } from 'preact/hooks'
import { Hint } from './common'
import type { LiveControl, LiveSession } from './controller'
import { useEnv } from './env'

const labels = {
  pauseRecording: '録音を一時停止',
  pauseHints: 'ヒントを10分停止',
  fewer: 'ヒントの確認を最短12秒間隔に変更',
  normal: 'ヒントの確認を最短4秒間隔に戻す',
}

// Only an entire wearer-entered instruction can offer a local control.
export function liveControl(text: string): LiveControl | undefined {
  const s = text
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .replace(/[。.!]$/u, '')
  if (/^(?:録音|会話|セッション)を?一時停止(?:して(?:ください)?)?$|^pause (?:the )?(?:session|recording)$/u.test(s))
    return 'pauseRecording'
  if (
    /^(?:自動)?ヒントを?、? ?(?:10|十) ?分(?:間)? ?(?:一時停止|停止|止め)(?:して|て)?(?:ください)?$|^pause (?:cues|hints) for (?:ten|10) minutes$/u.test(
      s,
    )
  )
    return 'pauseHints'
  if (/^(?:自動)?ヒント(?:の頻度)?を?(?:減らして|少なくして)(?:ください)?$|^fewer(?: cues| hints)?$/u.test(s))
    return 'fewer'
  if (/^(?:自動)?ヒント(?:の頻度)?を?(?:通常|元)に戻して(?:ください)?$|^normal (?:cues|hints)$/u.test(s))
    return 'normal'
}

export function ConfirmControl({
  live,
  command,
  clear,
  undo,
}: {
  live: LiveSession
  command: LiveControl
  clear: () => void
  undo?: boolean
}) {
  const env = useEnv()
  const pending = useRef(false)
  const stopped = command === 'pauseHints' && (live.cueState === 'paused' || live.cueState === 'off')
  const run = async () => {
    if (pending.current || stopped) return
    pending.current = true
    try {
      const operation = env.controller.controlLive?.(live.id, command)
      // Pause publishes its phase synchronously. The mic alert and live state
      // own feedback, even when saving finishes after a later resume.
      if (command === 'pauseRecording' && operation) {
        const current = env.controller.getState().live
        if (current?.id === live.id && current.phase === 'paused') clear()
        await operation
        return
      }
      if (await operation) {
        clear()
        env.overlays.toast(
          command === 'normal' ? 'ヒントの確認を通常の間隔に戻しました。' : labels[command] + 'しました。',
        )
      } else env.overlays.toast('操作できませんでした。会話の状態を確認してください。', 'danger')
    } catch {
      env.overlays.toast('操作に失敗しました。録音とヒントの状態を確認してください。', 'danger')
    } finally {
      pending.current = false
    }
  }
  return (
    <>
      {command === 'pauseHints' && !stopped && <Hint>10分後にヒントがオンになり、グラスに表示されます。</Hint>}
      {command === 'pauseHints' && !stopped && live.translating && (
        <Hint>自動翻訳も10分間停止します。翻訳中の処理を取り消し、停止中の発言は後から翻訳しません。</Hint>
      )}
      {!undo && (
        <Hint>{stopped ? 'ヒントはすでに停止中です。' : 'この会話だけの操作です。入力した文はAIに送りません。'}</Hint>
      )}
      <ion-button
        expand="block"
        class="ion-margin-horizontal"
        disabled={stopped || live.phase !== 'live'}
        data-testid={undo ? 'undo-fewer' : 'live-control'}
        onClick={run}
      >
        {labels[command]}
      </ion-button>
    </>
  )
}
