import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { activeStt, originOf } from '../config'
import type { DictationHandle } from '../dictation'
import { isCaptionsOnly } from '../modes'
import { Hint, WarnCard } from './common'
import { useController, useData, useEnv } from './env'
import { inTransition } from './nav'

export function EditorVoice({
  field = 'question',
  playing = false,
  disabled,
  useText,
  listening,
}: {
  field?: 'question' | 'task' | 'inbox' | 'chat-filter' | 'reply'
  playing?: boolean
  disabled: boolean
  useText: (text: string) => void
  listening: (busy: boolean) => void
}) {
  const { live } = useController()
  const { settings, pendingAI } = useData()
  const mic = live?.mic ?? 'phone'
  return (
    <VoiceInput
      key={JSON.stringify([live?.id, mic])}
      playing={playing}
      id={live?.id}
      mic={mic}
      field={field}
      useText={useText}
      listening={listening}
      disabled={
        disabled ||
        !!pendingAI ||
        !settings.display.showSupport ||
        !!(live && (live.phase !== 'live' || !live.ai.showSupport || isCaptionsOnly(live.mode)))
      }
    />
  )
}

export function VoiceInput({
  playing = false,
  mic,
  listening,
  id,
  field,
  disabled,
  useText,
}: {
  playing?: boolean
  mic?: 'glasses' | 'phone'
  listening?: (busy: boolean) => void
  id?: string | undefined
  field: 'question' | 'guidance' | 'task' | 'inbox' | 'chat-filter' | 'reply'
  disabled?: boolean
  useText: (text: string) => void
}) {
  const env = useEnv()
  const { settings } = useData()
  const host = originOf(activeStt(settings)?.endpoint.baseUrl ?? '')
  const pending = useRef<DictationHandle | undefined>(undefined)
  const root = useRef<HTMLElement>(null)
  const [finishing, setFinishing] = useState(false)
  const [busy, setBusy] = useState(false)
  const lock = (value: boolean) => {
    setBusy(value)
    listening?.(value)
  }
  const [draft, set] = useState('')
  const [error, report] = useState('')
  const watchExit = useRef<() => void>(() => {})
  const ready = () =>
    (!env.stackTab || env.nav.current() === env.stackTab) &&
    env.store.active() &&
    !document.hidden &&
    root.current?.isConnected &&
    !root.current.closest('[hidden],.ion-page-hidden,.tab-hidden') &&
    !inTransition(root.current)
  useLayoutEffect(() => {
    let lifetime: AbortSignal | undefined
    const reset = () => {
      lifetime?.removeEventListener('abort', reset)
      pending.current?.cancel()
      pending.current = undefined
      lock(false)
      set('')
      report('')
    }
    const hide = () => {
      if (document.hidden) reset()
    }
    watchExit.current = () => {
      lifetime?.removeEventListener('abort', reset)
      lifetime = env.controller.voiceSignal
      lifetime?.addEventListener('abort', reset, { once: true })
    }
    const origin = env.stackTab ?? env.nav.current()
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
  const hold = field === 'reply' || field === 'task' || field === 'inbox' || field === 'chat-filter'
  const discard = () => {
    set('')
    if (hold) listening?.(false)
  }
  const begin = async () => {
    if (pending.current || playing || disabled || !ready()) return
    report('')
    if (!hold) set('')
    if (env.store.get().settings !== settings) return
    const job =
      id === undefined
        ? env.controller.dictatePhone?.()
        : mic
          ? env.controller.dictate?.(id, mic)
          : env.controller.dictate?.(id)
    if (!job) return report('音声入力を開始できません。ほかの音声入力を終了し、録音と認識の状態を確認してください。')
    watchExit.current()
    pending.current = job
    setFinishing(false)
    void job.finishingSignal?.then(() => {
      if (pending.current === job) setFinishing(true)
    })
    lock(true)
    const result = await job.result
    if (pending.current !== job) return
    pending.current = undefined
    const visible = !!ready()
    setBusy(false)
    listening?.(hold && visible && ('text' in result || !!draft))
    if (!visible) return
    if ('text' in result) set(result.text)
    else report(result.error)
  }
  return (
    <section style={{ overflowWrap: 'anywhere' }} ref={root} data-testid={'voice-' + field}>
      <Hint>
        {id !== undefined && '音声入力中は会話の記録と字幕が途切れます。'}
        {mic === 'phone' ? 'スマホ' : mic === 'glasses' ? 'グラス' : '現在'}のマイクで周囲の声も拾います。
        {settings.localSpeech
          ? '音声は端末内で認識します。'
          : '音声認識先（' + (host || '未設定') + '）に別途接続するため、追加料金がかかる場合があります。'}
      </Hint>
      {field === 'task' && (
        <Hint>
          会話を保存しないときも「保存」を押したやることは端末に残ります。
          {!settings.display.showSupport
            ? '音声入力には会話サポートをオンにしてください。'
            : disabled
              ? '現在は音声入力を使えません。'
              : ''}
        </Hint>
      )}
      {busy ? (
        <>
          <Hint>
            {finishing
              ? '音声入力を止めました。認識結果を待っています。'
              : settings.localSpeech
                ? '音声入力中です。「話し終えた」を押してください。最長20秒です。'
                : '音声入力中です。話し終えて約2秒後、または開始から20秒で終了します。'}
          </Hint>
          {!finishing && <ion-button onClick={() => pending.current?.finish()}>話し終えた</ion-button>}
          <ion-button fill="clear" onClick={() => pending.current?.cancel()}>
            中止
          </ion-button>
        </>
      ) : (
        <>
          {draft && (
            <>
              <p>{draft}</p>
              <Hint>
                聞き取りに誤りや抜けがないか確認し、入力欄で修正してください。
                {field === 'task' ? '反映するか破棄してから保存してください。' : 'まだ送信や操作は行いません。'}
              </Hint>
              <ion-button
                data-testid="use-voice"
                disabled={disabled}
                onClick={() => {
                  if (!disabled && ready()) {
                    useText(draft)
                    discard()
                  }
                }}
              >
                入力欄を置き換える
              </ion-button>
              <ion-button fill="clear" onClick={discard}>
                破棄
              </ion-button>
            </>
          )}
          <ion-button data-testid="begin-voice" fill="outline" disabled={disabled || playing} onClick={begin}>
            {draft
              ? '話し直す'
              : field === 'task'
                ? 'やることを音声入力'
                : field === 'reply'
                  ? '返信を音声入力'
                  : field === 'chat-filter'
                    ? '検索語を音声入力'
                    : field === 'question' || field === 'inbox'
                      ? '質問を音声入力'
                      : '指示を音声入力'}
          </ion-button>
        </>
      )}
      {error && <WarnCard>{error}</WarnCard>}
    </section>
  )
}
