import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { activeStt, originOf } from '../config'
import type { DictationHandle } from '../dictation'
import { Hint, WarnCard } from './common'
import { useData, useEnv } from './env'
import { inTransition } from './nav'

export function VoiceInput({
  id,
  field,
  disabled,
  useText,
}: {
  id: string
  field: 'question' | 'guidance'
  disabled?: boolean
  useText: (text: string) => void
}) {
  const env = useEnv()
  const { settings } = useData()
  const host = originOf(activeStt(settings)?.endpoint.baseUrl ?? '')
  const pending = useRef<DictationHandle | undefined>(undefined)
  const root = useRef<HTMLElement>(null)
  const [busy, lock] = useState(false)
  const [draft, set] = useState('')
  const [error, report] = useState('')
  const ready = () =>
    env.store.active() &&
    !document.hidden &&
    root.current?.isConnected &&
    !root.current.closest('[hidden],.ion-page-hidden,.tab-hidden') &&
    !inTransition(root.current)
  useLayoutEffect(() => {
    const reset = () => {
      pending.current?.cancel()
      pending.current = undefined
      lock(false)
      set('')
      report('')
    }
    const hide = () => {
      if (document.hidden) reset()
    }
    const origin = env.nav.current()
    const off = env.nav.subscribe(() => {
      if (env.nav.current() !== origin) reset()
    })
    const nav = root.current?.closest('ion-nav')
    nav?.addEventListener('ionNavWillChange', reset)
    window.addEventListener('pagehide', reset)
    document.addEventListener('visibilitychange', hide)
    return () => {
      off()
      nav?.removeEventListener('ionNavWillChange', reset)
      window.removeEventListener('pagehide', reset)
      document.removeEventListener('visibilitychange', hide)
      reset()
    }
  }, [id, env, settings, disabled])
  const begin = async () => {
    if (pending.current || disabled || !ready()) return
    report('')
    set('')
    const job = env.controller.dictate?.(id)
    if (!job) return report('音声入力を開始できません。ほかの音声入力を終了し、録音と認識の状態を確認してください。')
    pending.current = job
    lock(true)
    const result = await job.result
    if (pending.current !== job) return
    pending.current = undefined
    lock(false)
    if (!ready()) return
    if ('text' in result) set(result.text)
    else report(result.error)
  }
  return (
    <section ref={root} data-testid={'voice-' + field}>
      <Hint>
        音声入力中は会話の記録と字幕が途切れます。現在のマイクで周囲の声も拾います。音声認識先（{host || '未設定'}
        ）に別途接続するため、追加料金がかかる場合があります。
      </Hint>
      {busy ? (
        <>
          <Hint>音声入力中です。話し終えて約2秒後、または開始から20秒で終了します。</Hint>
          <ion-button onClick={() => pending.current?.finish()}>話し終えた</ion-button>
          <ion-button fill="clear" onClick={() => pending.current?.cancel()}>
            中止
          </ion-button>
        </>
      ) : (
        <>
          {draft && (
            <>
              <p>{draft}</p>
              <Hint>聞き取りに誤りや抜けがないか確認し、入力欄で修正してください。まだ送信や操作は行いません。</Hint>
              <ion-button
                data-testid="use-voice"
                disabled={disabled}
                onClick={() => {
                  if (!disabled && ready()) {
                    useText(draft)
                    set('')
                  }
                }}
              >
                入力欄を置き換える
              </ion-button>
              <ion-button fill="clear" onClick={() => set('')}>
                破棄
              </ion-button>
            </>
          )}
          <ion-button data-testid="begin-voice" fill="outline" disabled={disabled} onClick={begin}>
            {draft ? '話し直す' : field === 'question' ? '質問を音声入力' : '指示を音声入力'}
          </ion-button>
        </>
      )}
      {error && <WarnCard>{error}</WarnCard>}
    </section>
  )
}
