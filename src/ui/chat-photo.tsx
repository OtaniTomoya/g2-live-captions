import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { preparePhoto } from '../chat-photo'
import { abortable } from '../llm/client'
import { isCaptionsOnly } from '../modes'
import { browserSocketUrl, shortcutOrigin } from '../providers'
import { BrowserReceiver } from './browser-receiver'
import { evChecked, Hint, WarnCard } from './common'
import { useController, useData, useEnv } from './env'
import { inTransition } from './nav'
import { ShortcutReceiver } from './shortcut-receiver'

type Selection =
  | { photo: string; ready: boolean; warning?: string }
  | { error: string }
  | { loading: true }
  | { replacing: 'empty' | 'existing' }
  | { transfer: AbortController; kind: 'browser' | 'shortcut' }

export function useChatPhoto(disabled: boolean, attached: boolean, allowRemote: boolean) {
  const env = useEnv()
  const { settings } = useData()
  const { live } = useController()
  const session =
    live?.phase === 'live' &&
    !live.lensOff &&
    live.ai.showSupport &&
    settings.display.showSupport &&
    !isCaptionsOnly(live.mode)
      ? live.id
      : undefined
  const [lens, choose] = useState<string>()
  useLayoutEffect(() => choose(undefined), [session])
  const picker = useRef<HTMLInputElement>(null)
  const current = useRef<Selection | undefined>(undefined)
  const pending = useRef<AbortController | undefined>(undefined)
  const [selected, set] = useState<Selection>()
  const [generation, renew] = useState(0)
  function change(value?: Selection) {
    choose(undefined)
    current.current = value
    set(value)
  }
  function clear() {
    if (current.current && 'transfer' in current.current) current.current.transfer.abort()
    pending.current?.abort()
    pending.current = undefined
    change()
    renew((n) => n + 1)
  }
  useLayoutEffect(() => {
    const host = env.controller.historySignal
    host?.addEventListener('abort', clear, { once: true })
    return () => host?.removeEventListener('abort', clear)
  }, [env, generation])
  useLayoutEffect(() => {
    const off = env.nav.subscribe(() => {
      if (env.nav.current() !== env.stackTab) clear()
    })
    const hide = () => {
      // The native chooser may hide this page before it returns the replacement.
      if (document.hidden && current.current && !('replacing' in current.current)) clear()
    }
    window.addEventListener('pagehide', clear)
    document.addEventListener('visibilitychange', hide)
    return () => {
      off()
      window.removeEventListener('pagehide', clear)
      document.removeEventListener('visibilitychange', hide)
      clear()
    }
  }, [settings, env, attached])
  const active = (input: HTMLInputElement) =>
    input === picker.current &&
    input.isConnected &&
    !env.controller.historySignal?.aborted &&
    env.store.active() &&
    env.store.get().settings === settings &&
    env.nav.current() === env.stackTab &&
    !inTransition(input) &&
    !input.closest('[hidden].ion-page,.ion-page-hidden,.tab-hidden')
  const remote = allowRemote && !disabled && !attached && !settings.privateMode
  const relay = remote ? browserSocketUrl() : undefined
  const shortcut = remote ? shortcutOrigin() : undefined
  const intake = selected && 'transfer' in selected ? selected : undefined
  const endpoint = intake?.kind === 'shortcut' ? shortcut : relay
  const Receiver = intake?.kind === 'shortcut' ? ShortcutReceiver : BrowserReceiver
  useLayoutEffect(() => {
    if (!intake || current.current !== intake) return
    if (!endpoint) return clear()
    const page = picker.current?.closest('.ion-page')
    const nav = page?.closest('ion-nav')
    const tabs = page?.closest('ion-tabs')
    const stop = () => {
      if (current.current === intake) clear()
    }
    page?.addEventListener('ionViewWillLeave', stop)
    nav?.addEventListener('ionNavWillChange', stop)
    tabs?.addEventListener('ionTabsWillChange', stop)
    return () => {
      page?.removeEventListener('ionViewWillLeave', stop)
      nav?.removeEventListener('ionNavWillChange', stop)
      tabs?.removeEventListener('ionTabsWillChange', stop)
    }
  }, [intake, endpoint])
  async function pick(input: HTMLInputElement) {
    const file = input.files?.[0]
    input.value = ''
    if ((current.current && 'transfer' in current.current) || !file || pending.current || disabled || !active(input))
      return
    const job = new AbortController()
    pending.current = job
    change({ loading: true })
    const signal = AbortSignal.any([job.signal, AbortSignal.timeout(15000)])
    try {
      if (document.hidden)
        await abortable(
          new Promise<void>((resolve) =>
            document.addEventListener('visibilitychange', () => resolve(), { once: true, signal }),
          ),
          signal,
        )
      if (document.hidden || !active(input) || signal.aborted) throw new Error()
      const photo = await abortable(preparePhoto(file, signal), signal)
      if (job.signal.aborted) return
      if (!active(input) || document.hidden) return clear()
      change({ photo, ready: false })
    } catch {
      if (!job.signal.aborted)
        change({ error: '写真を読み込めません。JPEGかPNGの画像を選び直すか、写真を外してください。' })
    } finally {
      if (pending.current === job) pending.current = undefined
    }
  }
  const photo = selected && 'photo' in selected ? selected.photo : undefined
  const loading = !!selected && 'loading' in selected
  const controls = (
    <section>
      <input
        key={generation}
        hidden
        type="file"
        ref={picker}
        accept="image/jpeg,image/png"
        data-testid="photo-input"
        onCancel={(e) => {
          if (
            e.currentTarget === picker.current &&
            current.current &&
            'replacing' in current.current &&
            current.current.replacing === 'empty'
          )
            clear()
        }}
        onChange={(e) => void pick(e.currentTarget)}
      />
      {relay && !selected && (
        <ion-button
          fill="outline"
          data-testid="browser-open"
          onClick={() => {
            if (!picker.current || !active(picker.current) || document.hidden || current.current || pending.current)
              return
            change({ kind: 'browser', transfer: new AbortController() })
          }}
        >
          ブラウザーの画像を受け取る
        </ion-button>
      )}
      {shortcut && !selected && (
        <ion-button
          fill="outline"
          data-testid="shortcut-open"
          onClick={() => {
            if (!picker.current || !active(picker.current) || document.hidden || current.current || pending.current)
              return
            change({ kind: 'shortcut', transfer: new AbortController() })
          }}
        >
          ショートカットの写真を受け取る
        </ion-button>
      )}
      {endpoint && intake && (
        <Receiver
          endpoint={endpoint}
          signal={intake.transfer.signal}
          active={() => current.current === intake && !!picker.current && active(picker.current)}
          finish={(photo, warning?: string) => {
            if (current.current !== intake) return
            if (!photo || !picker.current || !active(picker.current) || document.hidden) return clear()
            change({ photo, ready: false, ...(warning ? { warning } : {}) })
            intake.transfer.abort()
          }}
        />
      )}
      {!intake && (
        <ion-button
          fill="outline"
          data-testid="photo-pick"
          disabled={disabled || loading}
          onClick={() => {
            if (disabled || loading || !picker.current || !active(picker.current)) return
            if (current.current && 'transfer' in current.current) return
            if (current.current) {
              if (!('replacing' in current.current)) change({ replacing: 'existing' })
            } else if (relay || shortcut) change({ replacing: 'empty' })
            picker.current.click()
          }}
        >
          {selected ? '写真を選び直す' : '写真を添付'}
        </ion-button>
      )}
      {selected && !intake && (
        <ion-button fill="clear" data-testid="photo-remove" onClick={clear}>
          写真を外す
        </ion-button>
      )}
      <Hint>JPEG・PNG 1枚、10 MiB・2400万画素まで。画像対応のAIが必要です。</Hint>
      {selected && 'replacing' in selected && <Hint>写真を選び直すか、写真を外してください。</Hint>}
      {loading && <Hint>写真を準備しています。</Hint>}
      {selected && 'error' in selected && <WarnCard>{selected.error}</WarnCard>}
      {photo && (
        <>
          {selected && 'warning' in selected && selected.warning && <WarnCard>{selected.warning}</WarnCard>}
          <img
            data-testid="photo-preview"
            src={photo}
            onLoad={() => {
              if (current.current === selected) change({ ...selected, photo, ready: true })
            }}
            onError={() => {
              if (current.current === selected)
                change({ error: '写真を表示できません。選び直すか、写真を外してください。' })
            }}
            alt="送信する写真"
            style={{ display: 'block', margin: 'auto', maxWidth: '90%', maxHeight: '40vh', objectFit: 'contain' }}
          />
          {session && selected && 'ready' in selected && selected.ready && (
            <ion-list inset={true}>
              <ion-item>
                <ion-toggle
                  data-testid="photo-lens"
                  checked={lens === session}
                  disabled={disabled}
                  onionChange={(e: Event) => choose(evChecked(e) ? session : undefined)}
                >
                  回答をグラスにも表示
                </ion-toggle>
              </ion-item>
              <Hint>この写真への説明を先頭から最大400文字表示します。会話記録には追加しません。</Hint>
            </ion-list>
          )}
          <Hint>
            写真を上記のAIに送ります。追加料金がかかる場合があります。写り込んだ個人情報やキーは自動で隠せません。写真はこの質問だけに使います。質問と回答は次の質問にも使われ、履歴保存がオンなら端末に残ります。
          </Hint>
        </>
      )}
    </section>
  )
  return {
    controls,
    lensSession: lens === session ? session : undefined,
    clear,
    photo,
    blocked: !!selected && !('ready' in selected && selected.ready),
    unchanged: () => current.current === selected,
  }
}
