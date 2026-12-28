import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { receiptCode, receiveShortcut } from '../shortcut-photo'
import { evValue, Hint, WarnCard } from './common'

type Intake = {
  endpoint: string
  signal: AbortSignal
  active: () => boolean
  finish: (photo?: string, warning?: string) => void
}
export function ShortcutReceiver({ endpoint, signal, active, finish }: Intake) {
  const [code, edit] = useState('')
  const [message, report] = useState('')
  const [busy, wait] = useState(false)
  const job = useRef<AbortController | undefined>(undefined)
  useLayoutEffect(() => () => job.current?.abort(), [])
  const valid = () => !document.hidden && !signal.aborted && active()
  async function run(discard: boolean) {
    if (job.current || !valid()) return
    const receipt = code.trim()
    if (!receiptCode.safeParse(receipt).success) return report('ショートカットの受取コードを貼り付けてください。')
    const controller = new AbortController()
    job.current = controller
    wait(true)
    edit('')
    report('')
    const result = await receiveShortcut(
      endpoint,
      receipt,
      discard,
      AbortSignal.any([signal, controller.signal]),
      valid,
    )
    if (controller.signal.aborted || signal.aborted) return
    if (!valid()) return finish()
    job.current = undefined
    wait(false)
    if ('photo' in result) return finish(result.photo, result.warning)
    report('deleted' in result ? 'サーバーから写真を削除しました。' : result.error)
  }
  return (
    <ion-list inset={true}>
      <ion-list-header>ショートカットの写真</ion-list-header>
      <Hint>
        ショートカットで写真を送ってから、この画面で受取コードを貼り付けてください。受取先は{' '}
        <span style={{ overflowWrap: 'anywhere' }}>{new URL(endpoint).hostname}</span>
        です。投稿から5分以内に受け取ってください。受け取るとサーバーから削除します。AIへの送信は写真を確認してから選べます。
      </Hint>
      <ion-item>
        <ion-input
          label="受取コード"
          labelPlacement="stacked"
          type="password"
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck={false}
          data-testid="shortcut-code"
          value={code}
          disabled={busy}
          onionInput={(e: Event) => {
            if (!job.current) edit(evValue(e))
          }}
        />
      </ion-item>
      {message && <WarnCard>{message}</WarnCard>}
      {busy ? (
        <Hint>処理しています。</Hint>
      ) : (
        <>
          <ion-button data-testid="shortcut-get" onClick={() => void run(false)}>
            写真を受け取る
          </ion-button>
          <ion-button data-testid="shortcut-delete" fill="outline" color="danger" onClick={() => void run(true)}>
            受け取らずにサーバーから削除
          </ion-button>
        </>
      )}
      <ion-button fill="clear" data-testid="shortcut-close" onClick={() => finish()}>
        閉じる
      </ion-button>
    </ion-list>
  )
}
