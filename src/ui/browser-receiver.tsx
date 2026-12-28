import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { browserChannel, type ChannelStatus } from '../browser-channel'
import { pairingCode } from '../browser-protocol'
import { preparePhoto } from '../chat-photo'
import { BROWSER_EMAIL } from '../providers'
import { evValue, Hint, WarnCard } from './common'

type Intake = {
  endpoint: string
  signal: AbortSignal
  active: () => boolean
  finish: (photo?: string) => void
}
type Review = { photo: string; accept: () => void }

export function BrowserReceiver({ endpoint, signal, active, finish }: Intake) {
  const [code, edit] = useState('')
  const [message, explain] = useState('')
  const [stage, report] = useState<ChannelStatus>()
  const [started, start] = useState(false)
  const [preview, show] = useState<Review>()
  const [loaded, mark] = useState(false)
  const channel = useRef<ReturnType<typeof browserChannel> | undefined>(undefined)
  const disposed = useRef(false)
  const valid = () => !disposed.current && !signal.aborted && !document.hidden && active()
  function close() {
    disposed.current = true
    channel.current?.close()
    channel.current = undefined
  }
  useLayoutEffect(() => {
    signal.addEventListener('abort', close, { once: true })
    return () => {
      signal.removeEventListener('abort', close)
      close()
    }
  }, [signal])
  function connect(mail: boolean) {
    if (channel.current || !valid()) return
    const pairing = mail ? null : pairingCode.safeParse(code.trim().toUpperCase()).data
    if (pairing === undefined) return explain('拡張に表示された英数字6文字を入力してください。')
    edit('')
    explain('')
    start(true)
    let chosen: string | undefined
    async function accept(bytes: ArrayBuffer, lifetime: AbortSignal) {
      const file = new File([bytes], 'screen.jpg', { type: 'image/jpeg' })
      const photo = await preparePhoto(file, lifetime)
      if (!valid() || lifetime.aborted) return false
      return new Promise<boolean>((resolve) => {
        lifetime.addEventListener('abort', () => resolve(false), { once: true })
        show({
          photo,
          accept: () => {
            if (chosen || lifetime.aborted || !valid()) return
            chosen = photo
            resolve(true)
          },
        })
      })
    }
    const update = (state: ChannelStatus) => {
      if (!valid()) return
      if (state.kind === 'ready' && state.received === 1 && chosen) {
        close()
        finish(chosen)
        return
      }
      if (state.kind === 'ended') {
        chosen = undefined
        close()
        show(undefined)
        explain('接続が終了しました。画像は添付していません。閉じてから接続をやり直してください。')
      }
      report(state)
    }
    try {
      const socket = new WebSocket(endpoint)
      const client = browserChannel(
        socket,
        new URL(endpoint).origin.replace(/^wss:/, 'https:'),
        { kind: 'phone', code: pairing, accept },
        valid,
        update,
      )
      if (valid()) channel.current = client
      else client.close()
    } catch {
      update({ kind: 'ended', uncertain: false })
    }
  }
  return (
    <section>
      <Hint>
        接続先　{new URL(endpoint).hostname}。接続ごとに1枚受け取れます。画像を受け取るだけではAIに送りません。
      </Hint>
      {!started && (
        <>
          <ion-list inset={true}>
            <ion-item>
              <ion-input
                label="接続コード"
                labelPlacement="stacked"
                autocomplete="off"
                autocorrect="off"
                spellcheck={false}
                value={code}
                data-testid="browser-code"
                onionInput={(e: Event) => edit(evValue(e))}
              />
            </ion-item>
          </ion-list>
          <ion-button data-testid="browser-join" onClick={() => connect(false)}>
            ブラウザーに接続
          </ion-button>
          {BROWSER_EMAIL && (
            <>
              <Hint>
                PCの拡張で「メール接続を開始」を押した方は、コードを入力せずにこちらを選びます。確認メールはPCで開いてください。
              </Hint>
              <ion-button fill="outline" data-testid="browser-mail" onClick={() => connect(true)}>
                メールで接続
              </ion-button>
            </>
          )}
        </>
      )}
      {started && !stage && <Hint>接続しています。</Hint>}
      {stage?.kind === 'mailPair' && (
        <Hint>PCで「確認メールを送る」を押してください。スマホはこのまま開いておいてください。</Hint>
      )}
      {stage?.kind === 'mailSent' && (
        <Hint>5分以内にPCでメールのリンクを開き、接続を確認してください。スマホはこのまま開いておいてください。</Hint>
      )}
      {stage?.kind === 'exchanging' && <Hint>照合番号を準備しています。</Hint>}
      {stage?.kind === 'verify' && (
        <>
          <Hint>ブラウザーと全32桁を照合してください。違う場合は閉じてください。</Hint>
          <p>{stage.compare.match(/.{4}/g)?.join(' ')}</p>
          <ion-button
            data-testid="browser-match"
            onClick={() => {
              if (valid()) channel.current?.approve(stage.compare)
            }}
          >
            すべて一致したので接続
          </ion-button>
        </>
      )}
      {stage?.kind === 'waiting' && <Hint>ブラウザーでの承認を待っています。</Hint>}
      {stage?.kind === 'ready' && <Hint>接続しました。ブラウザーから画像を送信してください。</Hint>}
      {stage?.kind === 'busy' && !preview && <Hint>画像を確認しています。</Hint>}
      {preview && (
        <>
          <img
            data-testid="browser-preview"
            src={preview.photo}
            alt="ブラウザーから届いた画像"
            style={{ display: 'block', margin: 'auto', maxWidth: '90%', maxHeight: '40vh', objectFit: 'contain' }}
            onLoad={() => mark(true)}
            onError={() => channel.current?.close()}
          />
          <Hint>受け取るとブラウザーに受領を知らせます。写り込んだ個人情報やキーを確認してください。</Hint>
          <ion-button
            data-testid="browser-accept"
            disabled={!loaded}
            onClick={() => {
              if (loaded) preview.accept()
            }}
          >
            画像を受け取って添付
          </ion-button>
        </>
      )}
      {message && <WarnCard>{message}</WarnCard>}
      <ion-button
        fill="clear"
        data-testid="browser-cancel"
        onClick={() => {
          close()
          finish()
        }}
      >
        受け取りを閉じる
      </ion-button>
    </section>
  )
}
