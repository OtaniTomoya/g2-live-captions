import { z } from 'zod'
import { backupCredential } from './backup-credential'
import type { readTranscript } from './backup-transcript'
import { containsStoredKey, type Settings } from './config'
import { type CueRow, correction, hasVisibleText, type MinuteRow, type SessionRow } from './db'
import { type Recap, responseSchema, styles, validQuote } from './recap'
import { uniqueReplacement } from './session-chat'
import { termProposal } from './transcript/review'

type Speech = ReturnType<typeof readTranscript>
const key = z.int().positive()
const revision = z.int().nonnegative()
const base = { id: key, at: z.number() }
const cue = z.strictObject({
  ...base,
  kind: z.enum(['cue', 'action', 'summary']),
  label: z.string(),
  text: z.string(),
  trigger: z.string(),
  quiet: z.boolean(),
  code: z.string().optional(),
})
const point = responseSchema.shape.points.element
const sources = z
  .array(point.shape.sources.element.omit({ turn: true }).extend({ id: key, start: revision }))
  .min(1)
  .max(6)
const minute = z.strictObject({
  ...base,
  kind: z.enum(['topic', 'qa', 'todo']),
  text: z.string(),
  answer: z.string(),
  revision: revision.optional(),
  status: z.enum(['open', 'done', 'dismissed', 'dismissedDone']).optional(),
  accepted: z.strictObject({ revision, sources }).optional(),
})
const recap = z.strictObject({
  revision,
  at: z.number(),
  count: key,
  style: z.enum(styles),
  template: z.strictObject({ id: z.string().min(1), version: revision, name: z.string() }),
  incomplete: z.boolean().optional(),
  interrupted: z.boolean().optional(),
  uncited: z.array(z.strictObject({ from: z.number(), to: z.number() })).optional(),
  points: z.array(point.extend({ sources })).min(1).max(32),
  terms: z
    .array(termProposal.extend({ turn: key, evidence: key }))
    .max(32)
    .optional(),
})
const history = z.strictObject({
  version: z.literal(1),
  revision,
  cues: z.array(cue),
  minutes: z.array(minute),
  recap: recap.optional(),
})
function invalid(): never {
  throw Error('invalid saved history')
}
export function readHistory(input: unknown, speech: Speech, settings: Settings) {
  const parsed = history.safeParse(input)
  if (!parsed.success) invalid()
  const h = parsed.data
  const lines = speech.segments.map((row) => row.editedText ?? row.text)
  const byId = new Map(speech.segments.map((row, i) => [row.id, lines[i]]))
  function check(refs: z.infer<typeof sources>, rev: number) {
    if (rev > h.revision) invalid()
    for (const { id, start, quote } of refs) {
      const text = byId.get(id)
      if (
        text === undefined ||
        (rev === h.revision && (!validQuote(text, quote) || text.slice(start, start + quote.length) !== quote))
      )
        invalid()
    }
  }
  for (const rows of [h.cues, h.minutes]) if (new Set(rows.map((row) => row.id)).size !== rows.length) invalid()
  for (const m of h.minutes) {
    if (m.kind !== 'todo' && (m.status || m.accepted)) invalid()
    if (m.accepted) check(m.accepted.sources, m.accepted.revision)
  }
  if (h.recap) {
    const r = h.recap
    if (r.count !== lines.length || r.revision !== h.revision) invalid()
    for (const p of r.points) check(p.sources, r.revision)
    const targets = new Set<number>()
    for (const t of r.terms ?? []) {
      const text = lines[t.turn - 1]
      if (
        !text ||
        targets.has(t.turn) ||
        t.turn === t.evidence ||
        !hasVisibleText(t.before) ||
        !hasVisibleText(t.after) ||
        !uniqueReplacement(text, t.before, t.after) ||
        !lines[t.evidence - 1]?.includes(t.after) ||
        !correction.safeParse(text.replace(t.before, t.after)).success
      )
        invalid()
      targets.add(t.turn)
    }
  }
  JSON.stringify(h, (field, value: unknown) => {
    if (
      typeof value === 'string' &&
      (field === 'id' && z.uuidv4().safeParse(value).success
        ? containsStoredKey(value, settings)
        : backupCredential(value, settings))
    )
      invalid()
    return value
  })
  return h
}

export function projectHistory(
  session: SessionRow,
  speech: Speech,
  cues: readonly CueRow[],
  minutes: readonly MinuteRow[],
  saved: Recap | undefined,
  settings: Settings,
) {
  if (
    !session.id ||
    !Number.isFinite(session.endedAt) ||
    cues.some((c) => c.sessionId !== session.id) ||
    minutes.some((m) => m.sessionId !== session.id) ||
    (saved && saved.sessionId !== session.id)
  )
    invalid()
  const current = saved && {
    revision: saved.revision,
    at: saved.at,
    count: saved.count,
    style: saved.style,
    template: saved.template,
    incomplete: saved.incomplete,
    interrupted: saved.interrupted,
    uncited: saved.uncited,
    points: saved.points,
    terms: saved.terms,
  }
  return readHistory(
    {
      version: 1,
      revision: session.transcriptRevision ?? 0,
      recap: current,
      cues: cues.map(({ id, at, kind, label, text, trigger, quiet, code }) => ({
        id,
        at,
        kind,
        label,
        text,
        trigger,
        quiet,
        code,
      })),
      minutes: minutes.map(({ id, at, kind, text, answer, revision, status, accepted }) => ({
        id,
        at,
        kind,
        text,
        answer,
        revision,
        status,
        accepted,
      })),
    },
    speech,
    settings,
  )
}
