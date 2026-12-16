import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { Hint, MicCloseCard } from './common'
import { useController, useData, useEnv } from './env'
import { inTransition } from './nav'

export function usePhoneVoice(disabled: boolean) {
  const env = useEnv()
  const { controller, nav } = env
  const { settings } = useData()
  const { live, selfCheck, selfCheckStopping, asking, reading, micCloseError } = useController()
  const unavailable = !!(live || selfCheck?.done === false || selfCheckStopping || asking || reading || micCloseError)
  const root = useRef<HTMLElement>(null)
  const current = useRef<AbortController | null>(null)
  const [enabled, set] = useState(false)
  const [busy, lock] = useState(false)
  const [message, report] = useState('')
  const reset = () => {
    current.current?.abort()
    current.current = null
    set(false)
    lock(false)
    report('')
  }
  useLayoutEffect(() => {
    const hide = () => {
      if (document.hidden) reset()
    }
    const off = nav.subscribe(() => {
      if (nav.current() !== env.stackTab) reset()
    })
    window.addEventListener('pagehide', reset)
    document.addEventListener('visibilitychange', hide)
    return () => {
      off()
      window.removeEventListener('pagehide', reset)
      document.removeEventListener('visibilitychange', hide)
      reset()
    }
  }, [settings, nav, unavailable, env])
  function active() {
    const el = root.current
    return (
      !unavailable &&
      el?.isConnected &&
      !document.hidden &&
      !el.closest('[hidden],.ion-page-hidden,.tab-hidden') &&
      !inTransition(el) &&
      nav.current() === env.stackTab &&
      env.store.active() &&
      env.store.get().settings === settings
    )
  }
  async function play(text: string | null, mode: AbortController | null) {
    if (!mode || current.current !== mode || mode.signal.aborted || !active() || !controller.speakPhone) return
    lock(true)
    report('')
    let issue = ''
    try {
      issue = await controller.speakPhone(text, settings, mode.signal)
    } catch {
      issue = '読み上げを開始できませんでした。'
    }
    if (current.current !== mode) return
    lock(false)
    if (issue) {
      reset()
      report(issue)
    }
  }
  function enable() {
    if (current.current || disabled || !active()) return
    const mode = new AbortController()
    current.current = mode
    const el = root.current
    el?.closest('ion-nav')?.addEventListener('ionNavWillChange', reset, { signal: mode.signal })
    el?.closest('ion-tabs')?.addEventListener('ionTabsWillChange', reset, { signal: mode.signal })
    controller.voiceSignal?.addEventListener('abort', reset, { once: true, signal: mode.signal })
    set(true)
    void play(null, mode)
  }
  const controls = controller.speakPhone && (
    <section ref={root}>
      <Hint>
        音声モードでは新しい回答をスマホで読み上げます。周囲にも聞こえます。朝は1日1回挨拶します。再生中はスマホのマイクで音量だけを端末内で確認し、話しかけると止まります。周囲の音や読み上げの声で止まる場合はイヤホンをお使いください。
      </Hint>
      {micCloseError ? (
        <MicCloseCard />
      ) : unavailable ? (
        <Hint>録音やグラスでの操作を終了すると使えます。</Hint>
      ) : enabled ? (
        <>
          <Hint>
            {busy
              ? '読み上げ中です。準備やマイクの終了を待つ場合があります。'
              : '音声モードです。質問を入力し、確認してから送信してください。'}
          </Hint>
          <ion-button fill="outline" data-testid="voice-disable" onClick={reset}>
            音声モードを終了
          </ion-button>
        </>
      ) : (
        <ion-button fill="outline" data-testid="voice-enable" disabled={disabled} onClick={enable}>
          音声モードを開始
        </ion-button>
      )}
      {message && <Hint>{message}</Hint>}
    </section>
  )
  return { controls, busy, reset, current, play }
}
