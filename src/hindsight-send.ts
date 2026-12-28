import { z } from 'zod'
import type { Settings } from './config'
import type { AppDB } from './db'
import { hindsightSpeech, retainSpeech, validDestination } from './hindsight'
import { abortable } from './llm/client'

const record = z.strictObject({
  started: z.int().nonnegative(),
  id: z.uuidv4(),
  document: z.uuidv4(),
  revision: z.uuidv4(),
  state: z.enum(['unknown', 'accepted', 'access', 'busy', 'invalid', 'cancelled']),
})
export type HindsightRecord = z.infer<typeof record>
type Owner = { automatic?: string; settings: Settings; active: () => boolean; signal: AbortSignal }
async function snapshot(db: AppDB, id: string, owner: Owner, reservation?: string) {
  const { settings, active, signal } = owner
  const connection = settings.hindsight
  if (
    !active() ||
    signal.aborted ||
    settings.privateMode ||
    !connection ||
    !validDestination(connection, settings) ||
    (await db.deletion.count())
  )
    return
  const session = await db.sessions.get(id)
  if (!session || session.endedAt === null) return
  const previous = session.hindsight ? record.parse(session.hindsight) : undefined
  const mode = await db.modes.get(session.modeId)
  if (
    owner.automatic &&
    (previous?.id !== reservation ||
      session.mergeId ||
      session.saveIncomplete ||
      mode?.hindsight?.consent !== owner.automatic ||
      mode.hindsight.revision !== connection.revision ||
      mode.hindsight.mode !== session.modeId)
  )
    return
  const rows = await db.segments.where('sessionId').equals(id).limit(5001).toArray()
  const speech = hindsightSpeech(session, mode, rows, settings)
  if (!speech || !active() || signal.aborted) return
  return {
    ...speech,
    id,
    origin: connection.origin,
    bank: connection.bank,
    mode: session.modeId,
    revision: connection.revision,
    previous,
    incomplete: !!session.saveIncomplete || session.gaps.length > 0,
  }
}
export type HindsightPreview = NonNullable<Awaited<ReturnType<typeof snapshot>>>
export function previewSpeech(db: AppDB, id: string, owner: Owner) {
  return db.transaction('r', [db.sessions, db.segments, db.modes, db.deletion], () => snapshot(db, id, owner))
}

function matches(
  current: HindsightPreview | undefined,
  preview: HindsightPreview,
  expected: HindsightRecord | undefined,
) {
  return !(
    !current ||
    current.origin !== preview.origin ||
    current.bank !== preview.bank ||
    current.revision !== preview.revision ||
    current.content !== preview.content ||
    current.count !== preview.count ||
    current.mode !== preview.mode ||
    current.incomplete !== preview.incomplete ||
    current.previous?.document !== expected?.document ||
    current.previous?.revision !== expected?.revision ||
    current.previous?.started !== expected?.started ||
    current.previous?.id !== expected?.id ||
    current.previous?.state !== expected?.state
  )
}

export async function deliverPreview(
  db: AppDB,
  preview: HindsightPreview,
  owner: Owner & { verify: () => Promise<boolean> },
) {
  const { settings, active, signal } = owner
  const connection = settings.hindsight
  if (!connection) return 'changed'
  const reserved = await db.transaction('rw', [db.sessions, db.segments, db.modes, db.deletion], async () => {
    const current = await snapshot(db, preview.id, owner)
    if (!current || !matches(current, preview, preview.previous)) return
    const { previous, revision } = current
    const started = Date.now()
    if (previous?.state === 'unknown' && started < previous.started + 30000) return 'pending' as const
    const attempt: HindsightRecord = {
      started,
      id: crypto.randomUUID(),
      document: previous?.revision === revision ? previous.document : crypto.randomUUID(),
      revision,
      state: 'unknown',
    }
    if (!(await db.sessions.update(current.id, { hindsight: attempt }))) return
    return { attempt, current }
  })
  if (!reserved) return 'changed'
  if (reserved === 'pending') return 'pending'
  const { attempt, current } = reserved
  const { origin, bank, apiKey } = connection
  const reservedUntil = attempt.started + 30000
  const verified = await abortable(
    Promise.resolve().then(owner.verify),
    AbortSignal.any([signal, AbortSignal.timeout(5000)]),
  ).catch(() => false)
  const latest = verified
    ? await db
        .transaction('r', [db.sessions, db.segments, db.modes, db.deletion], () =>
          snapshot(db, current.id, owner, attempt.id),
        )
        .catch(() => undefined)
    : undefined
  const result = !matches(latest, current, attempt)
    ? 'cancelled'
    : await retainSpeech(
        { origin, bank, apiKey },
        { document: attempt.document, content: current.content },
        settings,
        signal,
        () => active() && Date.now() >= attempt.started && Date.now() < reservedUntil,
        reservedUntil,
      )
  if (result !== 'unknown') {
    await db
      .transaction('rw', db.sessions, async () => {
        const session = await db.sessions.get(current.id)
        if (session?.hindsight?.id === attempt.id)
          await db.sessions.update(current.id, { hindsight: { ...attempt, state: result } })
      })
      .catch(() => {})
  }
  return result
}
