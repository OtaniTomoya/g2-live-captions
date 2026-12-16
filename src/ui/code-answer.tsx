import { useState } from 'preact/hooks'
import { useEnv } from './env'
import { currentExport, publishExport } from './export-job'

export function CodeAnswer({ code }: { code: string }) {
  const env = useEnv()
  const [notice, report] = useState('')
  async function copy(e: Event) {
    const button = e.currentTarget as HTMLElement
    if (!env.store.active()) return
    if (currentExport()) return report('ほかのコピーや書き出しが終わるまでお待ちください。')
    const token = Symbol()
    publishExport({ token, phase: 'copy' })
    report('')
    let message = 'コピーしました。'
    try {
      await navigator.clipboard.writeText(code)
    } catch {
      message = 'コピーできませんでした。コードを選択してコピーしてください。'
    } finally {
      if (currentExport()?.token === token) {
        publishExport(null)
        if (button.isConnected && env.store.active() && !button.closest('[hidden],.ion-page-hidden,.tab-hidden'))
          report(message)
      }
    }
  }
  return (
    <div class="answer-code">
      <pre>
        <code>{code}</code>
      </pre>
      <ion-button fill="clear" size="small" data-testid="copy-code" onClick={copy}>
        コードをコピー
      </ion-button>
      <div role="status" class="hint">
        {notice}
      </div>
    </div>
  )
}
