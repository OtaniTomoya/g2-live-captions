import { z } from 'zod'
import { backupCredential } from './backup-credential'
import { hindsightConnection as connection, containsStoredKey, hasDedicatedKey, type Settings } from './config'
import type { SegmentRow, SessionRow } from './db'
import { abortable } from './llm/client'
import type { Mode } from './modes'
import { CAPTIONS_ONLY_ID, TRANSLATE_ID } from './modes'
import { hindsightOrigin } from './providers'
import { usableSpeech } from './recap'
import { limitedBody } from './search'

const submission = z.strictObject({
  document: z.uuidv4(),
  content: z
    .string()
    .min(1)
    .max(32000)
    .refine((v) => !!v.trim()),
})
export type HindsightConnection = z.infer<typeof connection>
export type HindsightSubmission = z.infer<typeof submission>

export function validDestination({ origin, bank, apiKey }: HindsightConnection, settings: Settings) {
  return !(
    origin !== hindsightOrigin() ||
    hasDedicatedKey(apiKey.slice(4)) ||
    containsStoredKey(apiKey, { ...settings, hindsight: null }) ||
    containsStoredKey(bank, settings) ||
    (!z.uuid().safeParse(bank).success && backupCredential(bank, settings)) ||
    bank.includes(apiKey)
  )
}

export async function retainSpeech(
  destination: HindsightConnection,
  item: HindsightSubmission,
  settings: Settings,
  signal: AbortSignal,
  current: () => boolean,
  reservedUntil?: number,
) {
  if (signal.aborted || !current() || settings.privateMode) return 'cancelled'
  const parsed = connection.safeParse(destination)
  const payload = submission.safeParse(item)
  if (!parsed.success || !payload.success) return 'invalid'
  const { origin, apiKey, bank } = parsed.data
  const { document, content } = payload.data
  if (
    !validDestination(parsed.data, settings) ||
    (settings.hindsight &&
      (settings.hindsight.origin !== origin ||
        settings.hindsight.apiKey !== apiKey ||
        settings.hindsight.bank !== bank)) ||
    backupCredential(content, settings) ||
    hasDedicatedKey(content.normalize('NFKC').replace(/[\s\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu, ''))
  )
    return 'invalid'
  const operation = crypto.randomUUID()
  const body = JSON.stringify({ async: true, operation_id: operation, items: [{ document_id: document, content }] })
  if (body.includes(apiKey) || containsStoredKey(body, settings) || new TextEncoder().encode(body).length > 128 * 1024)
    return 'invalid'
  const timeout = 20000
  if (reservedUntil !== undefined && Date.now() + timeout >= reservedUntil) return 'cancelled'
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)])
  try {
    const response = await abortable(
      fetch(origin + '/v1/default/banks/' + bank + '/memories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        signal: deadline,
        body,
      }),
      deadline,
    )
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => {})
      if (response.status === 401 || response.status === 403) return 'access'
      if (response.status === 429) return 'busy'
      return 'unknown'
    }
    const ack = z.object({
      success: z.literal(true),
      async: z.literal(true),
      operation_id: z.literal(operation),
      bank_id: z.literal(bank),
      items_count: z.literal(1),
    })
    const result = await abortable(limitedBody(response, deadline, 8192).json(), deadline)
    if (deadline.aborted || !current() || !ack.safeParse(result).success) return 'unknown'
    return 'accepted'
  } catch {
    return 'unknown'
  }
}

export function hindsightSpeech(
  session: SessionRow,
  mode: Mode | undefined,
  rows: readonly SegmentRow[],
  settings: Settings,
) {
  if (
    settings.privateMode ||
    !mode ||
    mode.id !== session.modeId ||
    mode.noSave !== false ||
    mode.id === CAPTIONS_ONLY_ID ||
    mode.id === TRANSLATE_ID ||
    session.imported !== undefined ||
    !Number.isFinite(session.endedAt) ||
    rows.length > 5000
  )
    return
  const speech: SegmentRow[] = []
  let size = 0
  for (const row of rows) {
    if (row.sessionId !== session.id) return
    if (row.source === 'tab') continue
    if (
      row.source !== undefined ||
      !Number.isFinite(row.at) ||
      typeof (row.editedText ?? row.text) !== 'string' ||
      !usableSpeech(row)
    )
      return
    const text = row.editedText ?? row.text
    size += text.length
    if (size > 32000 || backupCredential(text, settings)) return
    speech.push(row)
  }
  if (!speech.length) return
  speech.sort((a, b) => a.at - b.at || a.id! - b.id!)
  const content = speech
    .map((row, i) => (i && !row.joinedToPrevious ? '\n' : '') + (row.editedText ?? row.text))
    .join('')
  if (content.length > 32000 || backupCredential(content, settings)) return
  return { content, count: speech.length }
}
