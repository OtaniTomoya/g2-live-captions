import { useState } from 'preact/hooks'
import { redact } from '../config'
import type { SpeechContext } from '../stt/hosted-tags'
import { Hint } from './common'
import { useData } from './env'

export function SpeechContextList({ items }: { items: readonly SpeechContext[] | undefined }) {
  const [count, more] = useState(20)
  const { settings } = useData()
  if (!items?.length) return null
  return (
    <ion-accordion-group>
      <ion-accordion value="context">
        <ion-item slot="header">
          <ion-label class="ion-text-wrap">周辺音と推定話者（{items.length}件）</ion-label>
        </ion-item>
        <div slot="content">
          <Hint>認識時の参考情報です。本文の編集は反映されません。周辺音はAIや検索には送りません。</Hint>
          {items.slice(-count).map(({ at, label, text }, i) => (
            <ion-item key={i}>
              <ion-label class="ion-text-wrap">
                <p>
                  {new Date(at).toLocaleTimeString('ja-JP')}　{redact(label, settings)}
                </p>
                {redact(text, settings)}
              </ion-label>
            </ion-item>
          ))}
          {items.length > count && (
            <ion-button fill="clear" onClick={() => more(count + 20)}>
              前の20件を表示
            </ion-button>
          )}
        </div>
      </ion-accordion>
    </ion-accordion-group>
  )
}
