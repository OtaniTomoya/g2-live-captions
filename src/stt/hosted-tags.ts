import { z } from 'zod'
import { normalizeText } from './timeline'

export type HostedLine =
  { kind: 'speech'; text: string; label?: string } | { kind: 'broadcast' | 'effect' | 'unknown'; text: string }

export type SpeechContext = { at: number; label: string; text: string }
export function splitHosted(lines: HostedLine[], at: number) {
  const context: SpeechContext[] = []
  const speech: string[] = []
  for (const line of lines) {
    if (line.kind === 'speech') {
      speech.push(line.text)
      if (line.label) context.push({ at, label: '推定話者 ' + line.label, text: line.text })
    } else
      context.push({
        at,
        label: line.kind === 'broadcast' ? 'テレビ' : line.kind === 'effect' ? '効果音' : '周辺音',
        text: line.text,
      })
  }
  return { text: speech.join('\n'), context }
}

const response = z.object({
  text: z.string().max(200000),
  language: z
    .string()
    .regex(/^[a-z]{2}$/)
    .optional(),
})
const label = /^(?:S[0-9]{1,4}|[\p{L}][\p{L}\p{M}・ .'-]{0,39})$/u
// Fully dotted initials followed by a surname are names. Reserve ambiguous spaced codes for context.
function isSpeaker(tag: string) {
  if (!label.test(tag) || /^(?:TV|SFX)$/i.test(tag.replace(/[\s\p{P}]/gu, ''))) return false
  if (/^(?:[A-Z]\.\s*){2,}\p{L}[\p{L}\p{M}'・ -]*$/u.test(tag)) return true
  return !/^(?:T[\s\p{P}]*V|S[\s\p{P}]*F[\s\p{P}]*X)\b/iu.test(tag)
}

export function hostedLines(input: unknown, mode: 'live' | 'replay' = 'live') {
  const { text, language } = response.parse(input)
  if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(text.replace(/[\r\n\t]/g, ''))) throw Error()
  if (mode === 'live' && text.length > 4096) throw Error()
  const lines: HostedLine[] = []
  let kind: HostedLine['kind'] = 'speech'
  let speaker: string | undefined
  for (const line of text
    .replaceAll('［', '[')
    .replaceAll('］', ']')
    .split(/\r\n?|\n/u)) {
    let first = true
    for (const token of line.trim().split(/(?=\[)/u)) {
      const atStart = first
      first = false
      let body = token
      if (token.startsWith('[')) {
        speaker = undefined
        const end = token.indexOf(']')
        const tag = token.slice(1, end).trim().normalize('NFKC')
        body = token.slice(end + 1)
        if (end < 0 || !tag) {
          kind = 'unknown'
          body = token
        } else if (/^TV$/i.test(tag)) kind = 'broadcast'
        else if (/^SFX(?:\s*:|$)/i.test(tag)) {
          kind = 'effect'
          body = tag.replace(/^SFX\s*:?\s*/i, '') + ' ' + body
        } else if (kind !== 'speech' && !atStart) body = token
        else if (isSpeaker(tag)) {
          kind = 'speech'
          speaker = tag
        } else {
          kind = 'unknown'
          body = token
        }
      }
      const clean = normalizeText(body)
      if (!clean) continue
      if (clean.includes(']')) kind = 'unknown'
      lines.push(kind === 'speech' ? { kind, text: clean, ...(speaker && { label: speaker }) } : { kind, text: clean })
      if (lines.length > (mode === 'live' ? 32 : 5000)) throw Error()
    }
  }
  return { lines, language }
}
