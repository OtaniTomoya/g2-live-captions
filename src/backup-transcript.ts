import { z } from 'zod'
import { containsStoredKey, documentCredential, type Settings } from './config'
import { correction, participantName, type SegmentRow, type SessionRow } from './db'

const person = z.strictObject({ id: z.uuid(), name: participantName })
const segment = z.strictObject({
  id: z.int().positive(),
  at: z.number().finite(),
  speaker: z.enum(['self', 'other', 'unknown']),
  text: z.string().min(1),
  source: z.literal('tab').optional(),
  joinedToPrevious: z.boolean().optional(),
  editedText: correction.optional(),
  participantId: z.uuid().optional(),
})
const format = z.strictObject({ version: z.literal(1), participants: z.array(person), segments: z.array(segment) })

function invalid(): never {
  throw Error('invalid transcript backup')
}

export function readTranscript(value: unknown, settings: Settings) {
  const parsed = format.safeParse(value)
  if (!parsed.success) invalid()
  const { participants, segments } = parsed.data
  const people = new Set<string>()
  for (const { id, name } of participants) {
    if (people.has(id) || containsStoredKey(id, settings) || documentCredential(name, settings)) invalid()
    people.add(id)
  }
  const seen = new Set<number>()
  for (const row of segments) {
    if (seen.has(row.id) || (row.participantId && !people.has(row.participantId))) invalid()
    seen.add(row.id)
    if (documentCredential(row.text, settings) || (row.editedText && documentCredential(row.editedText, settings)))
      invalid()
  }
  // Joined chunks can reconstruct a key, including after editing or source filtering.
  function checkSequence(rows: typeof segments) {
    for (const edited of [false, true]) {
      if (edited && !rows.some((row) => row.editedText !== undefined)) continue
      const speech = rows
        .map((row, i) => (i && !row.joinedToPrevious ? ' ' : '') + (edited ? (row.editedText ?? row.text) : row.text))
        .join('')
      if (
        documentCredential(speech, settings) ||
        containsStoredKey(speech.replace(/[\s\p{Cf}\p{Variation_Selector}]/gu, ''), settings)
      )
        invalid()
    }
  }
  checkSequence(segments)
  if (segments.some((row) => row.source === 'tab') && segments.some((row) => !row.source)) {
    checkSequence(segments.filter((row) => row.source === 'tab'))
    checkSequence(segments.filter((row) => !row.source))
  }
  return parsed.data
}

export function projectTranscript(session: SessionRow, rows: readonly SegmentRow[], settings: Settings) {
  if (!session.id || !Number.isFinite(session.endedAt)) invalid()
  const participants = (session.participants ?? []).map(({ id, name }) => ({ id, name }))
  const segments = rows.map(
    ({ id, sessionId, at, speaker, text, source, joinedToPrevious, editedText, participantId }) => {
      if (sessionId !== session.id) invalid()
      return { id, at, speaker, text, source, joinedToPrevious, editedText, participantId }
    },
  )
  return readTranscript({ version: 1, participants, segments }, settings)
}
