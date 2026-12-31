import Dexie from 'dexie'
import { z } from 'zod'
import { queryInbox } from './chesly-inboxes'
import { type AppDB, localDay } from './db'
import { createSuggestedTask, taskFields } from './tasks'

export const dailyConsent = z.strictObject({
  revision: z.uuidv4(),
  target: z.string().regex(/^[a-f0-9]{64}$/),
  accounts: z
    .array(queryInbox)
    .min(1)
    .max(5)
    .refine((a) => new Set(a.map((i) => i.id)).size === a.length),
})
const time = z.int().positive().max(8640000000000000)
const receipt = z
  .strictObject({
    generation: z.uuidv4(),
    id: z.uuidv4(),
    day: z.iso.date(),
    cutoff: time,
    since: z.int().nonnegative(),
    outcome: z.enum(['unknown', 'skipped', 'partial', 'completed']),
    added: z.int().min(0).max(5),
  })
  .refine(
    (r) =>
      r.since < r.cutoff &&
      r.cutoff - r.since <= 86400000 &&
      (r.added === 0 || r.outcome === 'partial' || r.outcome === 'completed'),
  )
const ledger = z.strictObject({
  id: z.literal('current'),
  generation: z.uuidv4(),
  grant: dailyConsent.nullable(),
  last: receipt.nullable(),
})
export type DailyLedger = z.infer<typeof ledger>
type Active = () => boolean
function check(ok: boolean) {
  if (!ok) throw Error('daily unavailable')
}
export async function readDaily(db: AppDB) {
  return ledger.optional().parse(await db.cheslyDaily.get('current'))
}
export async function setDaily(db: AppDB, expected: string | undefined, input: DailyLedger['grant'], active: Active) {
  const grant = dailyConsent.nullable().parse(input)
  return db.transaction('rw', db.cheslyDaily, db.deletion, async () => {
    const old = await readDaily(db)
    check(old?.generation === expected && !(await db.deletion.get('all')) && active())
    const next = ledger.parse({ id: 'current', generation: crypto.randomUUID(), grant, last: old?.last ?? null })
    await db.cheslyDaily.put(next)
    check(active())
    return next
  })
}
export async function reserveDaily(db: AppDB, generation: string, active: Active) {
  check(!Dexie.currentTransaction)
  return db.transaction('rw', db.cheslyDaily, db.deletion, async () => {
    const row = await readDaily(db)
    if (!row?.grant || row.generation !== generation || (await db.deletion.get('all')) || !active())
      throw Error('daily unavailable')
    const cutoff = Date.now(),
      day = localDay(cutoff)
    if (row.last && (row.last.day >= day || row.last.cutoff >= cutoff)) return
    const last = receipt.parse({
      generation,
      id: crypto.randomUUID(),
      day,
      cutoff,
      since: Math.max(0, cutoff - 86400000, row.last?.cutoff ?? 0),
      outcome: 'unknown',
      added: 0,
    })
    await db.cheslyDaily.put({ ...row, last })
    check(active())
    return { generation, id: last.id, since: last.since, cutoff }
  })
}
type Run = NonNullable<Awaited<ReturnType<typeof reserveDaily>>>
function valid(row: DailyLedger | undefined, run: Run) {
  const at = Date.now()
  return (
    !!row?.grant &&
    row.generation === run.generation &&
    row.last?.generation === run.generation &&
    row.last.id === run.id &&
    row.last.outcome === 'unknown' &&
    row.last.cutoff === run.cutoff &&
    row.last.since === run.since &&
    at >= run.cutoff &&
    at - run.cutoff < 300000 &&
    localDay(at) === row.last.day
  )
}
export function currentDaily(db: AppDB, reservation: Run) {
  const run = { ...reservation }
  return db.transaction(
    'r',
    db.cheslyDaily,
    db.deletion,
    async () => !(await db.deletion.get('all')) && valid(await readDaily(db), run),
  )
}
const batch = z
  .array(
    z.strictObject({
      at: time,
      title: taskFields.shape.title,
      due: taskFields.shape.due.refine((d) => !d?.startsWith('0000-')),
    }),
  )
  .max(5)
export function finishDaily(
  db: AppDB,
  reservation: Run,
  outcome: 'skipped' | 'partial' | 'completed',
  input: z.input<typeof batch>,
  active: Active,
) {
  const run = { ...reservation }
  const items = batch.parse(input)
  check(outcome !== 'skipped' || !items.length)
  return db.transaction(
    'rw',
    [db.cheslyDaily, db.deletion, db.tasks, db.taskLinks, db.minutes, db.sessions, db.retention],
    async () => {
      const row = await readDaily(db)
      if (!row?.last || (await db.deletion.get('all'))) throw Error('daily unavailable')
      const current = () => active() && valid(row, run)
      check(current())
      let added = 0
      for (const { at, title, due } of items) {
        check(at > run.since && at <= run.cutoff)
        const result = await createSuggestedTask(db, { title, due, urgent: false, category: '個人' }, current)
        if (result === 'saved') added++
        else check(result === 'duplicate')
      }
      const last = receipt.parse({ ...row.last, outcome, added })
      await db.cheslyDaily.put({ ...row, last })
      check(current())
      return last
    },
  )
}

// Only repair invalid data, never a failed IndexedDB read. An unknown attempt
// consumes today so a fresh approval cannot replay an interrupted run.
export function dailyForSettings(db: AppDB) {
  return db.transaction('rw', db.cheslyDaily, async () => {
    const parsed = ledger.optional().safeParse(await db.cheslyDaily.get('current'))
    if (parsed.success) return parsed.data
    const cutoff = Date.now()
    const generation = crypto.randomUUID()
    const off = ledger.parse({
      id: 'current',
      generation,
      grant: null,
      last: {
        generation,
        id: crypto.randomUUID(),
        day: localDay(cutoff),
        cutoff,
        since: Math.max(0, cutoff - 86400000),
        outcome: 'unknown',
        added: 0,
      },
    })
    await db.cheslyDaily.put(off)
    return off
  })
}
