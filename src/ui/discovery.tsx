import { useRef, useState } from 'preact/hooks'
import { activeLlm, activeStt, recordChip } from '../config'
import { evValue } from './common'
import { errorText, useData, useEnv } from './env'
import { useToday } from './tasks'

const topics = [
  [
    '字幕だけ読みたい',
    '「設定」→「音声認識」で端末内のモデルを取得して選ぶか、外部の音声認識のAPIキーを設定してください。ホームでマイクを確認し、「字幕のみで開始」を押すとすぐに録音が始まります。外部サービスを使う場合は音声を送り、料金がかかることがあります。AIは使わず、アプリに会話の記録は残りません。',
  ],
  [
    '会話中にヒントがほしい',
    '音声認識とヒント用AIを設定してください。設定 → グラス表示で「会話サポート」をオンにします。ホームの「開始」でモードとマイクを選びます。通常は会話を端末に保存します。AIに発言を送り、料金がかかる場合があります。外部で音声認識する場合は音声も送ります。',
  ],
  [
    '外国語を訳したい',
    '「翻訳」でマイクを確認して「翻訳を開始」。音声認識と翻訳用AIを設定してください。外部で音声認識する場合は音声も送ります。AIに発言を送り、料金がかかる場合があります。「翻訳を停止」で終了します。翻訳の内容は保存しません。',
  ],
  [
    '会話を振り返りたい',
    '「会話」で保存済みの会話を開き、文字起こしを読み返せます。「会話に質問・訂正」でAIに聞くには会話サポートをオンにして、クイック操作用のAIを設定してください。質問や発言をAIに送ると料金がかかる場合があります。質問と回答は保存しません。',
  ],
  [
    '文章で質問したい',
    '質問 → AIとチャットで入力して「送信」。会話サポートをオンにし、クイック操作用のAIを設定します。入力文と直前のやり取りをAIに送り、料金がかかる場合があります。「履歴に48時間保存」は最初はオフです。',
  ],
  [
    'やることを整理したい',
    'ホーム → やること → やることを追加で内容を入力し、期限や急ぎを選んで「保存」。文字で入力すればAIや音声認識を使わず、この端末に保存できます。未完了で今日が期限の項目と期限切れの項目は「今日」で確認できます。',
  ],
] as const

export function Discovery({ onRead }: { onRead: (index: number) => void }) {
  return (
    <section aria-label="目的別の使い方">
      <h2>何を試してみますか？</h2>
      <p>選ぶと手順が開きます。録音や送信は始まりません。</p>
      <ion-accordion-group
        onionChange={(e: Event) => {
          const value = evValue(e)
          const index = topics.findIndex((_, i) => String(i) === value)
          if (index >= 0) onRead(index)
        }}
      >
        {topics.map(([label, copy], i) => (
          <ion-accordion key={label} value={String(i)}>
            <ion-item slot="header" data-testid={`tour-${i}`}>
              <ion-label class="ion-text-wrap">{label}</ion-label>
            </ion-item>
            <div slot="content" class="ion-padding" data-testid="tour-copy">
              {copy}
            </div>
          </ion-accordion>
        ))}
      </ion-accordion-group>
    </section>
  )
}

export function SetupRecap({ seen }: { seen: number[] }) {
  const { settings } = useData()
  const ai = activeLlm(settings)
  const speech = activeStt(settings)
  return (
    <section>
      <h2>設定の振り返り</h2>
      {seen.length > 0 && (
        <p>
          確認した使い方 {seen.length}件<br />
          {seen.map((i) => topics[i]?.[0]).join('、')}
        </p>
      )}
      <p>
        既定のAI　{ai && recordChip(ai, 'llm') === '接続済み' ? '入力済み' : '要確認'}
        <br />
        音声認識　
        {settings.localSpeech ? '端末内' : speech && recordChip(speech, 'stt') === '接続済み' ? '入力済み' : '要確認'}
      </p>
      <p>
        入力状況だけを表示しています。「設定」の「動作チェック」は音声認識などの接続を試します。料金がかかる場合があります。
      </p>
    </section>
  )
}

export function FirstDay() {
  const env = useEnv()
  const { settings } = useData()
  const today = useToday()
  const [seen, visit] = useState<number[]>([])
  const saving = useRef(false)
  if (today !== settings.firstDay) return null
  const dismiss = async () => {
    if (saving.current) return
    saving.current = true
    try {
      await env.store.update((s) => ({ ...s, firstDay: undefined }))
    } catch (e) {
      saving.current = false
      if (env.store.active()) env.overlays.toast(errorText(e, env), 'danger')
    }
  }
  return (
    <section class="ion-padding" data-testid="first-day">
      <h2>初日の使い方ガイド</h2>

      <p>録音の前に周囲の人の同意を得て、ホームでマイクの選択を確認しましょう。</p>
      <Discovery onRead={(i) => visit((old) => (old.includes(i) ? old : [...old, i]))} />
      <SetupRecap seen={seen} />
      <ion-button expand="block" fill="clear" data-testid="first-day-dismiss" onClick={dismiss}>
        この案内を閉じる
      </ion-button>
    </section>
  )
}
