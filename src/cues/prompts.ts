import { z } from 'zod'
import type { Speaker } from '../db'
import { CUE_TYPES, type CueType, type Mode } from '../modes'

/**
 * Every LLM prompt (SPEC §6): cue checks, summary folds, quick actions. Compact English
 * instructions; output in the mode's output language. Pure functions.
 */

export const SUMMARY_MAX_CHARS = 1200
export const CUE_TEXT_MAX = 50
export const TRIGGER_MAX = 30

/** Clock context per request: local ISO 8601 with offset, weekday, IANA zone (SPEC §6, A30/A31). */
export function clockContext(now: number, timeZone: string = Intl.DateTimeFormat().resolvedOptions().timeZone): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    weekday: 'long',
    timeZoneName: 'longOffset',
  }).formatToParts(new Date(now))
  const p = (t: Intl.DateTimeFormatPartTypes) => parts.find((x) => x.type === t)?.value ?? ''
  const off = p('timeZoneName').replace(/^GMT/, '') || '+00:00'
  return `Now: ${p('year')}-${p('month')}-${p('day')}T${p('hour')}:${p('minute')}:${p('second')}${off} (${p('weekday')}), time zone ${timeZone}.`
}

const TRAILING = /[\s。．.!！、,…」』）)"'”’]+$/u
/** Utterance end that looks like a complete question (SPEC §6 trigger). */
export function isQuestion(text: string): boolean {
  const t = text.trim()
  if (/[?？]\s*$/.test(t)) return true
  return /(?:か|の|ですか|ますか|でしょう)$/.test(t.replace(TRAILING, ''))
}

/** Wire schema sent as json_schema (no length limits: not all strict modes accept them). */
export function cueWireSchema(types: readonly CueType[]) {
  const [first, ...rest] = types.length > 0 ? types : CUE_TYPES
  return z.object({
    cue: z.object({ type: z.enum([first as CueType, ...rest]), text: z.string(), trigger: z.string() }).nullable(),
  })
}

export interface ParsedCue {
  readonly type: CueType
  readonly text: string
  readonly trigger: string
}

/** Validates model output; null result = valid "no cue"; undefined = invalid (SPEC §6). */
export function parseCue(raw: string, enabled: readonly CueType[]): ParsedCue | null | undefined {
  let s = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
  let json: unknown
  try {
    json = JSON.parse(s)
  } catch {
    const a = s.indexOf('{')
    const b = s.lastIndexOf('}')
    if (a < 0 || b <= a) return undefined
    s = s.slice(a, b + 1)
    try {
      json = JSON.parse(s)
    } catch {
      return undefined
    }
  }
  if (enabled.length === 0) return undefined
  const [first, ...rest] = enabled
  const schema = z.object({
    cue: z
      .object({
        type: z.enum([first as CueType, ...rest]),
        text: z.string().trim().min(1).max(400),
        trigger: z
          .string()
          .trim()
          .transform((t) => t.slice(0, 200)),
      })
      .nullable(),
  })
  const r = schema.safeParse(json)
  return r.success ? r.data.cue : undefined
}

export function enabledTypes(m: Mode): CueType[] {
  return CUE_TYPES.filter((t) => m.cueTypes[t])
}

const TYPE_RULE: Readonly<Record<CueType, string>> = {
  answer: 'answer: answer a question someone asked (from transcript + your knowledge)',
  followUp: 'followUp: one question the wearer could ask next',
  explain: 'explain: define a term, name or reference the wearer may not know',
  factCheck: 'factCheck: correct a high-confidence false factual claim; never opinions',
  share: 'share: one relevant fact or topic the wearer could bring up',
  advice: 'advice: one short tactful suggestion for the wearer',
  recap: 'recap: short recap of what was said',
  fallacy: 'fallacy: name a logical fallacy or unsupported claim, any side',
}

export function languageName(code: string): string {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) ?? code
  } catch {
    return code
  }
}

const CLOCK_RULE =
  'Use the clock given for dates and times; for other time zones convert with IANA zone names on that date so DST applies.'

function modeLine(m: Mode): string {
  return `Mode: ${m.name}.${m.purpose ? ` Purpose: ${m.purpose}` : ''}`
}

export function cueSystemPrompt(m: Mode): string {
  const types = enabledTypes(m)
  const lang = languageName(m.outputLanguage)
  return [
    'You give silent cues on smart glasses during a live conversation. Default: no cue.',
    modeLine(m),
    'Reply with JSON only: {"cue":null} or {"cue":{"type":"...","text":"...","trigger":"..."}}.',
    `Allowed types:\n- ${types.map((t) => TYPE_RULE[t]).join('\n- ')}`,
    'cue must be null unless an allowed type clearly helps now. Plain statements and small talk get null.',
    'Answer a question only once it is complete.',
    types.includes('factCheck') ? 'A high-confidence false factual claim gets factCheck even without a question.' : '',
    types.includes('fallacy') ? 'Flag fallacies and weak claims even without a question.' : '',
    `text: at most ${CUE_TEXT_MAX} characters, plain text, no markdown or preamble, essentials only, in ${lang}.`,
    `trigger: the question or claim it responds to, copied verbatim from the transcript, at most ${TRIGGER_MAX} characters; empty if none.`,
    'Never repeat a recent cue.',
    CLOCK_RULE,
  ]
    .filter((x) => x !== '')
    .join('\n')
}

export interface ContextEntry {
  readonly text: string
  readonly speaker: Speaker
  /** After the last recap. */
  readonly afterRecap: boolean
}

export interface PromptContext {
  readonly clock: string
  /** Session context (SPEC §6.1: calendar event, stage 2); empty in this build. */
  readonly sessionContext: string
  readonly summary: string
  /** Folded speech after the last recap (shown right after the marker). */
  readonly sinceSummary?: string
  readonly entries: readonly ContextEntry[]
  readonly partial: string
  /** Recent cue texts (dedupe). */
  readonly recent: readonly string[]
  /** A recap was given earlier this session (the marker then goes before the first afterRecap entry). */
  readonly hadRecap: boolean
}

const WHO: Readonly<Record<Speaker, string>> = { self: 'Me', other: 'Other', unknown: '?' }
export const RECAP_MARK = '-- last recap --'

export function contextBlock(c: PromptContext): string {
  const lines: string[] = []
  let marked = false
  if (c.sinceSummary) {
    lines.push(RECAP_MARK, `(summary) ${c.sinceSummary}`)
    marked = true
  }
  for (const e of c.entries) {
    if (e.afterRecap && !marked && c.hadRecap) lines.push(RECAP_MARK)
    if (e.afterRecap) marked = true
    lines.push(`${WHO[e.speaker]}: ${e.text}`)
  }
  if (c.partial) lines.push(`(unfinished) ${c.partial}`)
  return [
    c.clock,
    c.sessionContext.trim() ? `Session context (wearer's calendar event):\n${c.sessionContext.trim()}` : '',
    c.summary ? `Summary of earlier conversation:\n${c.summary}` : '',
    `Transcript (oldest first; Me = wearer):\n${lines.length ? lines.join('\n') : '(nothing yet)'}`,
    c.recent.length ? `Recent cues:\n${c.recent.map((r) => `- ${r}`).join('\n')}` : '',
  ]
    .filter((x) => x !== '')
    .join('\n\n')
}

export type CheckReason =
  | { readonly kind: 'utterance' }
  | { readonly kind: 'question'; readonly question: string }
  | { readonly kind: 'silence' }
  | { readonly kind: 'opener' }
  | { readonly kind: 'recap' }

export function cueTask(r: CheckReason): string {
  switch (r.kind) {
    case 'utterance':
      return 'Task: decide whether the latest utterances need a cue.'
    case 'question':
      return `Task: this question was just asked: "${r.question}". Answer it if an allowed type fits; else null.`
    case 'silence':
      return 'Task: nobody has spoken for 30 s. Suggest one question or topic the wearer could raise, or null.'
    case 'opener':
      return 'Task: the session just started and it has been quiet for 30 s. Suggest one opener, or null.'
    case 'recap':
      return `Task: give a recap cue of what was said since "${RECAP_MARK}" (or all of it if absent).`
  }
}

export function cueUserPrompt(c: PromptContext, r: CheckReason): string {
  return `${contextBlock(c)}\n\n${cueTask(r)}`
}

export const SUMMARY_SYSTEM = [
  'You keep a running summary of a live conversation for an assistant.',
  `Merge the previous summary and the new excerpt into one updated summary of at most ${SUMMARY_MAX_CHARS} characters.`,
  'Keep facts, names, numbers, questions and answers, claims, decisions; drop filler; compress older parts first.',
  'Write in English; keep names and terms in their original script. Output only the summary.',
].join('\n')

/** `excerpt` as a string: a later summary to merge in (shown as `(summary) …`). */
export function summaryUserPrompt(summary: string, excerpt: readonly ContextEntry[] | string): string {
  const body =
    typeof excerpt === 'string' ? `(summary) ${excerpt}` : excerpt.map((e) => `${WHO[e.speaker]}: ${e.text}`).join('\n')
  return `Previous summary:\n${summary || '(none)'}\n\nNew excerpt:\n${body}`
}

export function actionSystemPrompt(m: Mode): string {
  return [
    'You help the wearer of smart glasses during a live conversation.',
    modeLine(m),
    'Do the request using the transcript and your general knowledge.',
    `Plain text, no markdown, essentials first, at most about 150 characters, in ${languageName(m.outputLanguage)}.`,
    CLOCK_RULE,
  ].join('\n')
}

export function actionUserPrompt(c: PromptContext, request: string): string {
  return `${contextBlock({ ...c, recent: [] })}\n\nRequest: ${request}`
}

/** Built-in 要約 action (actions menu, SPEC §5.4). */
export const SUMMARY_ACTION = {
  label: '要約',
  prompt: 'Summarize the conversation so far in a few short lines.',
} as const
