import { liveQuery } from 'dexie'
import { useLayoutEffect, useState } from 'preact/hooks'
import { scopeCurrent } from '../voice-profiles'
import { WarnCard } from './common'
import type { LiveSession } from './controller'
import { useEnv } from './env'

export function VoiceControl({ live }: { live: LiveSession }) {
  const {
    controller,
    store: { db },
    overlays,
  } = useEnv()
  const token = live.voiceConsent
  const modeId = live.mode.id,
    modeName = live.mode.name
  const [generation, set] = useState('')
  useLayoutEffect(() => {
    set('')
    if (!token) return
    const sub = liveQuery(async () => {
      try {
        const state = await db.voiceModel.get('state')
        if (!state?.generation || !(await scopeCurrent(db, { modeId, modeName, generation: state.generation })))
          return ''
        return state.generation
      } catch {
        return ''
      }
    }).subscribe({ next: set, error: () => set('') })
    return () => sub.unsubscribe()
  }, [db, modeId, modeName, token])
  if (live.voiceState === 'starting' || live.voiceState === 'ready')
    return (
      <ion-button expand="block" color="danger" onClick={() => controller.stopMatching?.()}>
        {live.voiceState === 'starting' ? '話者推定を準備中' : '話者を推定中'} ・ 停止
      </ion-button>
    )
  return (
    <>
      {live.voiceState === 'failed' && (
        <WarnCard>話者推定を停止しました。声の登録期限や変更、モデルの動作を確認してください。</WarnCard>
      )}
      {token && generation && (
        <ion-button
          fill="clear"
          expand="block"
          onClick={async () => {
            const ok = await overlays.confirm({
              header: '話者を推定しますか',
              message:
                '「' +
                live.mode.name +
                '」に登録した声と今からの会話をこの端末で照合します。未登録でも、質問画面で発言に名前を付け、本人の同意後に声の特徴を保存できます。推定名はスマホの字幕だけに表示し、保存しません。間違うことがあります。音声認識の送信先は変わりません。全員の同意を得てから開始し、参加者が増える前に停止してください。',
              confirm: '全員の同意を確認して開始',
            })
            if (ok && !controller.beginMatching?.(token, generation))
              overlays.toast('会話の状態が変わりました。もう一度確認してください。', 'danger')
          }}
        >
          登録した声で話者を推定
        </ion-button>
      )}
    </>
  )
}
