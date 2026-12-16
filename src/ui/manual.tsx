import { useState } from 'preact/hooks'
import { guide, manualQuestion, missingGuide } from '../manual'
import { evValue, Hint, Page } from './common'

export function GuideResults({ query, browse = false }: { query: string; browse?: boolean }) {
  const lines = guide(query, browse)
  return (
    <ion-list inset={true} data-testid="guide-results">
      <ion-list-header>
        <ion-label>スマホの操作手順　{lines.length}件</ion-label>
      </ion-list-header>
      {(lines.length ? lines : [missingGuide]).map((line) => (
        <ion-item key={line}>
          <ion-label class="ion-text-wrap">{line}</ion-label>
        </ion-item>
      ))}
    </ion-list>
  )
}

export function Manual() {
  const [text, set] = useState('')
  return (
    <Page title="使い方" back={true}>
      <Hint>設定や画面の名前で探せます。例「字幕の幅はどこ？」。端末内で検索します。設定は変わりません。</Hint>
      <ion-list inset={true}>
        <ion-item>
          <ion-input
            type="search"
            label="項目名"
            labelPlacement="stacked"
            data-testid="guide-input"
            maxlength={200}
            value={text}
            onionInput={(e: Event) => set(evValue(e))}
          />
        </ion-item>
      </ion-list>
      <GuideResults query={manualQuestion(text) ?? text} browse />
    </Page>
  )
}
