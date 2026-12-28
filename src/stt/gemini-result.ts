import { z } from 'zod'
import { normalizeText } from './timeline'

const transcript = z.strictObject({ text: z.string(), language: z.string() })
export const format = {
  type: 'json_schema' as const,
  json_schema: { name: 'transcript', schema: z.toJSONSchema(transcript, { target: 'openapi-3.0' }) },
}
const response = z.object({
  choices: z.tuple([
    z.object({
      finish_reason: z.literal('stop'),
      message: z.object({
        role: z.literal('assistant'),
        refusal: z.nullish(z.string().max(0)),
        tool_calls: z.nullish(z.array(z.unknown()).length(0)),
        function_call: z.nullish(z.never()),
        content: z.string().max(8192),
      }),
    }),
  ]),
})
export function parseSpeech(value: unknown) {
  const { message } = response.parse(value).choices[0]
  const { text, language } = transcript.parse(JSON.parse(message.content))
  if (
    text.length > 1024 ||
    (language && !/^[a-z]{2}$/.test(language)) ||
    /[\p{Cc}\p{Cs}]/u.test(text.replace(/[\n\r\t]/g, ''))
  )
    throw Error()
  const clean = normalizeText(text)
  return { text: clean, ...(clean && language && { language }) }
}
