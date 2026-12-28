import { useState } from 'preact/hooks'
import { z } from 'zod'
import { LLM_USES, type LlmRecord, llmForUse, type Settings, unsafeModelLabel } from '../config'
import { priceFor, type Rate, RateSchema } from '../llm/pricing'
import { evValue, Hint, Page } from './common'
import { useData, useEnv } from './env'

function models(s: Settings) {
  const records = new Map<string, LlmRecord>()
  for (const r of [...s.llmProviders, ...LLM_USES.map((u) => llmForUse(s, u))]) {
    if (r?.model.trim() && !unsafeModelLabel(r.label, s) && !unsafeModelLabel(r.model, s))
      records.set(JSON.stringify([r.id, r.endpoint.baseUrl, r.model]), r)
  }
  return records
}
export function PricesPage() {
  const { settings } = useData()
  const entries = models(settings)
  return (
    <Page title="AIの単価" back={true}>
      <Hint>
        100万トークンあたりの米ドルを入力します。変更は次の送信から反映されます。標準単価は2026年12月16日に確認したOpenAIの通常料金です。指定した単価は料金区分や転送先のモデルにかかわらず適用します。互換サービスの翻訳などで利用量が返らない場合は金額不明です。実際の請求額とは異なる場合があります。
      </Hint>
      {!entries.size && <Hint>「設定」の「AI」でモデル名を指定してください。</Hint>}
      {[...entries].map(([id, r]) => (
        <PriceEditor key={JSON.stringify([id, priceFor(settings, r)])} id={id} record={r} />
      ))}
    </Page>
  )
}
const amount = z
  .string()
  .trim()
  .regex(/^(?:\d+(?:\.\d*)?|\.\d+)(?:e-\d+)?$/)
  .refine((v) => Number(v) > 0 || !/[1-9]/.test(v.split('e')[0] ?? ''))
  .transform(Number)
const inputs = z.object({
  input: amount,
  output: amount,
  cached: z.union([z.literal('').transform(() => null), amount]),
})
const fields = [
  ['input', '入力'],
  ['cached', 'キャッシュ済み入力（不明なら空欄）'],
  ['output', '出力'],
] as const
function PriceEditor({ id, record: r }: { id: string; record: LlmRecord }) {
  const env = useEnv()
  const { settings } = useData()
  const current = priceFor(settings, r)
  const [draft, setDraft] = useState(() => ({
    input: String(current?.input ?? ''),
    output: String(current?.output ?? ''),
    cached: String(current?.cached ?? ''),
  }))
  const [busy, setBusy] = useState(false)
  const parsed = inputs.safeParse(draft)
  const rate = RateSchema.safeParse({ recordId: r.id, model: r.model, baseUrl: r.endpoint.baseUrl, ...parsed.data })
  const save = async (value: Rate | null) => {
    if (busy) return
    setBusy(true)
    try {
      await env.store.update((s) => {
        if (!models(s).has(id) || JSON.stringify(priceFor(s, r)) !== JSON.stringify(current)) throw new Error()
        const rates = (s.rates ?? []).filter(
          (x) => x.recordId !== r.id || x.model !== r.model || x.baseUrl !== r.endpoint.baseUrl,
        )
        if (value) rates.push(value)
        return { ...s, rates }
      })
      env.overlays.toast(value ? '単価を保存しました' : '指定した単価を解除しました', 'success')
    } catch {
      env.overlays.toast('単価を保存できませんでした。設定を確認してください。', 'danger')
    } finally {
      setBusy(false)
    }
  }
  return (
    <ion-list inset={true}>
      <ion-item>
        <ion-label style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
          接続先{settings.llmProviders.findIndex((x) => x.id === r.id) + 1}　{r.label}　{r.model}
          <p>{current?.manual ? '指定した単価' : current ? '標準単価' : '単価不明'}</p>
        </ion-label>
      </ion-item>
      {fields.map(([key, label]) => (
        <ion-item key={key}>
          <ion-input
            label={label}
            labelPlacement="stacked"
            inputmode="decimal"
            disabled={busy}
            value={draft[key]}
            data-field={'price-' + key}
            onionInput={(e: Event) => setDraft({ ...draft, [key]: evValue(e) })}
          />
        </ion-item>
      ))}
      {!rate.success && Object.values(draft).some(Boolean) && (
        <Hint>
          入力と出力は0より大きく100万以下の半角数字で指定してください。小数も使えます。キャッシュ済み入力は0も指定できます。
        </Hint>
      )}
      <ion-item>
        {current?.manual && (
          <ion-button fill="outline" disabled={busy} onClick={() => void save(null)} data-testid="reset-price">
            指定を解除
          </ion-button>
        )}
        <ion-button
          slot="end"
          disabled={busy || !rate.success}
          onClick={() => rate.success && void save(rate.data)}
          data-testid="save-price"
        >
          単価を保存
        </ion-button>
      </ion-item>
    </ion-list>
  )
}
