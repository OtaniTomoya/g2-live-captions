import { z } from 'zod'
import type { LlmRecord, Settings } from '../config'

// Standard text rates (input, output, cached input per million), verified 2026-12-16.
// https://developers.openai.com/api/docs/pricing.md
const standard = new Map<string, readonly [number, number, number | null]>([
  ['gpt-5.4-mini', [0.75, 4.5, 0.075]],
  ['gpt-5.4-nano', [0.2, 1.25, 0.02]],
  ['gpt-5.2', [1.75, 14, 0.175]],
  ['gpt-5.2-pro', [21, 168, null]],
  ['gpt-5.1', [1.25, 10, 0.125]],
  ['gpt-4.1', [2, 8, 0.5]],
  ['gpt-4.1-mini', [0.4, 1.6, 0.1]],
  ['gpt-4o', [2.5, 10, 1.25]],
  ['gpt-4o-mini', [0.15, 0.6, 0.075]],
])
export const officialBase = 'https://api.openai.com/v1'
const price = z.number().nonnegative().max(1_000_000)
export const RateSchema = z.object({
  recordId: z.string().min(1),
  baseUrl: z.string().max(2048),
  model: z.string().min(1).max(200),
  input: price.positive(),
  output: price.positive(),
  cached: price.nullable(),
})
export type Rate = z.infer<typeof RateSchema>
export function priceFor(s: Settings, r: LlmRecord) {
  const manual = s.rates?.find((x) => x.recordId === r.id && x.baseUrl === r.endpoint.baseUrl && x.model === r.model)
  if (manual) return { input: manual.input, output: manual.output, cached: manual.cached, manual: true }
  const entry = r.endpoint.baseUrl === officialBase && standard.get(r.model)
  if (!entry) return null
  const [input, output, cached] = entry
  return { input, output, cached, manual: false }
}
const tokens = z.number().int().nonnegative()
const details = z.object({ cached_tokens: tokens.optional() }).nullish()
const usage = z.object({
  input_tokens: tokens,
  output_tokens: tokens,
  input_tokens_details: details,
  total_tokens: tokens.optional(),
})
const chat = z
  .object({
    prompt_tokens: tokens,
    completion_tokens: tokens,
    prompt_tokens_details: details,
    total_tokens: tokens.optional(),
  })
  .transform((x) => ({
    input_tokens: x.prompt_tokens,
    output_tokens: x.completion_tokens,
    input_tokens_details: x.prompt_tokens_details,
    total_tokens: x.total_tokens,
  }))
const envelope = z.object({ usage: z.unknown(), service_tier: z.string().nullish() })
export function estimateUsd(rate: ReturnType<typeof priceFor>, style: LlmRecord['apiStyle'], raw: unknown) {
  if (!rate) return null
  const reply = envelope.safeParse(raw)
  if (!reply.success) return null
  const tier = reply.data.service_tier
  if (!rate.manual && tier != null && tier !== 'default' && tier !== 'standard') return null
  const counts = (style === 'chat' ? chat : usage).safeParse(reply.data.usage)
  if (!counts.success) return null
  const { input_tokens: i, output_tokens: o, input_tokens_details: d, total_tokens: t } = counts.data
  const c = d?.cached_tokens ?? 0
  if (!Number.isSafeInteger(i + o) || c > i || (t !== undefined && t !== i + o) || (c > 0 && rate.cached === null))
    return null
  const usd = ((i - c) * rate.input + c * (rate.cached ?? 0) + o * rate.output) / 1e6
  return Number.isFinite(usd) && usd > 0 ? usd : null
}
