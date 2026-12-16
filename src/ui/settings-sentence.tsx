import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { documentCredential, llmForUse, originOf, unsafeModelLabel, validateLlmRecord } from '../config'
import { shortInstruction } from '../generate-mode'
import { dedicatedSetting, type SettingsDraft } from '../settings-draft'
import { evValue, Hint } from './common'
import { useData } from './env'
import { useOperation } from './recap'

export function SettingsSentence() {
  const op = useOperation()
  const { settings, pendingAI } = useData()
  const { store, controller, nav } = op.env
  const [text, set] = useState('')
  const [draft, review] = useState<SettingsDraft>()
  const [saving, busy] = useState(false)
  const writing = useRef(false)
  const field = useRef<HTMLIonTextareaElement>(null)
  const generate = controller.generateSettings
  const provider = llmForUse(settings, 'actions')
  const target = provider ? originOf(provider.endpoint.baseUrl) + '　' + provider.model : ''
  const disabled =
    !generate ||
    !provider ||
    validateLlmRecord(provider).length ||
    unsafeModelLabel(target, settings) ||
    !settings.display.showSupport
  const problem = !text
    ? ''
    : !shortInstruction.safeParse(text).success
      ? '改行や制御文字を含めず500文字以内で入力してください。'
      : documentCredential(text, settings)
        ? 'キーや認証情報を取り除いてください。'
        : dedicatedSetting(text)
          ? '専用画面で変更する項目や複数の候補があります。希望する変更を絞ってください。'
          : ''
  useLayoutEffect(() => {
    const reset = () => {
      op.stop()
      review(undefined)
      set('')
      op.report('')
    }
    const page = field.current?.closest('ion-nav')
    const off = nav.subscribe(() => {
      if (nav.current() !== 'settings') reset()
    })
    page?.addEventListener('ionNavWillChange', reset)
    window.addEventListener('pagehide', reset)
    document.addEventListener('visibilitychange', reset)
    return () => {
      off()
      page?.removeEventListener('ionNavWillChange', reset)
      window.removeEventListener('pagehide', reset)
      document.removeEventListener('visibilitychange', reset)
    }
  }, [])
  useLayoutEffect(() => {
    op.stop()
    review(undefined)
    set('')
    op.report('')
  }, [settings])
  const propose = (e: Event) =>
    op.run(e, async (signal, active) => {
      if (disabled || !generate || problem || pendingAI || !text || settings !== store.get().settings) return
      const result = await generate(text, signal)
      if (!active() || settings !== store.get().settings) return
      if (!result.draft) return op.report(result.message)
      if (!result.draft.lines.length) return op.report('AIが提案した項目はすべて現在の設定と同じです。')
      review(result.draft)
    })
  const save = async () => {
    if (!draft || writing.current || !store.active() || document.hidden || nav.current() !== 'settings') return
    writing.current = true
    busy(true)
    try {
      await store.update(draft.apply)
      op.report('設定を変更しました。')
    } catch {
      op.report('保存できませんでした。設定を確認してもう一度お試しください。')
    } finally {
      writing.current = false
      busy(false)
    }
  }
  return (
    <>
      <ion-list inset={true}>
        <ion-item>
          <ion-textarea
            ref={field}
            data-testid="settings-text"
            label="文章で設定を変更"
            labelPlacement="stacked"
            placeholder="例　ダークにして字幕の幅を狭く"
            autoGrow={true}
            value={text}
            disabled={op.busy || saving}
            onionInput={(e: Event) => {
              set(evValue(e))
              review(undefined)
              op.report('')
            }}
          />
        </ion-item>
        {draft?.lines.map((line) => (
          <ion-item key={line}>
            <ion-label class="ion-text-wrap">{line}</ion-label>
          </ion-item>
        ))}
      </ion-list>
      {text && (
        <>
          <Hint>
            外観、字幕、ヒントの表示、待機画面の種類・消灯・時計・日付に対応します。マイクは「音声認識」、会話サポートや翻訳は「グラス表示」、費用は「費用上限」で直接変更してください。キーは「接続」の各サービスで、プライバシーはこの画面の「プライベートモード」で設定します。
          </Hint>
          <Hint>
            {problem ||
              (disabled ? (
                '会話サポートとクイック操作用AIを設定してください。'
              ) : (
                <>
                  入力文のみを<span style={{ overflowWrap: 'anywhere' }}>{target}</span>
                  に送ります。AIを1回利用し、料金がかかる場合があります。保存前に内容を確認できます。
                </>
              ))}
          </Hint>
          {draft ? (
            <>
              <Hint>表示された項目だけを変更します。AIの見落としや誤りがあれば取り消してください。</Hint>
              <ion-button data-testid="settings-apply" expand="block" disabled={saving} onClick={save}>
                この内容で保存
              </ion-button>
              <ion-button fill="outline" expand="block" disabled={saving} onClick={() => review(undefined)}>
                取り消す
              </ion-button>
            </>
          ) : (
            <ion-button
              data-testid="settings-propose"
              expand="block"
              disabled={!!(disabled || pendingAI || problem || op.busy || saving)}
              onClick={propose}
            >
              AIに変更案を依頼
            </ion-button>
          )}
        </>
      )}
      {op.busy && <Hint>変更案を作成しています。</Hint>}
      {op.status}
    </>
  )
}
