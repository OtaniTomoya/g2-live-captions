import Dexie from 'dexie'
import { z } from 'zod'
import { dailyConsent } from './chesly-daily'
import type { AppDB } from './db'
import { digestZone, morningDay } from './digest-wire'

const consent = dailyConsent.extend({ service: z.uuidv4(), zone: digestZone })
const result = z.enum(['unknown', 'skipped', 'changed', 'unavailable', 'accepted', 'blocked', 'expired'])
const receipt = z.strictObject({
  id: z.uuidv4(),
  day: z.iso.date(),
  cutoff: z.int().positive().max(8640000000000000),
  outcome: z.union([result, z.literal('reserved'), z.literal('reset')]),
})
const ledger = z.strictObject({
  id: z.literal('current'),
  generation: z.uuidv4(),
  grant: consent.nullable(),
  last: receipt.nullable(),
})
export type DigestLedger = z.infer<typeof ledger>
type Active = () => boolean
const hour = 3600000
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('digest unavailable')
}
const rows = z.array(ledger).max(1)
export async function readDigest(db: AppDB) {
  return rows.parse(await db.cheslyDigest.limit(2).toArray())[0]
}
async function save(db: AppDB, row: DigestLedger, active: Active) {
  check(!(row.grant ? await db.deletion.count() : await db.deletion.get('all')) && active())
  await db.cheslyDigest.put(row)
  check(active())
  return row
}
export function setDigest(db: AppDB, expected: string | undefined, input: DigestLedger['grant'], active: Active) {
  const grant = consent.nullable().parse(input)
  return db.transaction('rw', db.cheslyDigest, db.deletion, async () => {
    const old = await readDigest(db)
    check(old?.generation === expected)
    return save(db, { id: 'current', generation: crypto.randomUUID(), grant, last: old?.last ?? null }, active)
  })
}
export function resetMalformedDigest(db: AppDB, active: Active) {
  return db.transaction('rw', db.cheslyDigest, db.deletion, async () => {
    check(!rows.safeParse(await db.cheslyDigest.limit(2).toArray()).success)
    await db.cheslyDigest.clear()
    const cutoff = Date.now()
    const last = receipt.parse({
      id: crypto.randomUUID(),
      cutoff,
      day: new Date(cutoff).toISOString().slice(0, 10),
      outcome: 'reset',
    })
    return save(db, { id: 'current', generation: crypto.randomUUID(), grant: null, last }, active)
  })
}
export function reserveDigest(db: AppDB, expected: DigestLedger, active: Active) {
  const { generation, grant } = ledger.parse(expected)
  check(!Dexie.currentTransaction)
  return db.transaction('rw', db.cheslyDigest, db.deletion, async () => {
    const row = await readDigest(db)
    check(
      row?.grant && row.generation === generation && JSON.stringify(grant) === JSON.stringify(row.grant) && active(),
    )
    const cutoff = Date.now(),
      day = morningDay(row.grant.zone, cutoff)
    const prior = row.last
    if (!day || (prior && (prior.day >= day || cutoff - prior.cutoff < (prior.outcome === 'reset' ? 24 : 18) * hour)))
      return
    const last = receipt.parse({ id: crypto.randomUUID(), day, cutoff, outcome: 'reserved' })
    await save(db, { ...row, last }, active)
    return Object.freeze({
      generation,
      day,
      cutoff,
      id: last.id,
      since: Math.max(0, cutoff - 24 * hour, prior?.cutoff ?? 0),
      approved: JSON.stringify(row.grant),
    })
  })
}
type Run = NonNullable<Awaited<ReturnType<typeof reserveDigest>>>
function matches(row: DigestLedger | undefined, run: Run) {
  return (
    row?.generation === run.generation &&
    row.last?.id === run.id &&
    row.last?.day === run.day &&
    row.last?.cutoff === run.cutoff &&
    row.last?.outcome === 'reserved' &&
    JSON.stringify(row.grant) === run.approved
  )
}
export function currentDigest(db: AppDB, run: Run) {
  return db.transaction('r', db.cheslyDigest, db.deletion, async () => {
    if (await db.deletion.count()) return false
    const row = await readDigest(db)
    const now = Date.now()
    return (
      !!row?.grant &&
      matches(row, run) &&
      now >= run.cutoff &&
      now - run.cutoff < 300000 &&
      morningDay(row.grant.zone, now) === run.day
    )
  })
}
export function finishDigest(db: AppDB, run: Run, outcome: z.infer<typeof result>, active: Active) {
  return db.transaction('rw', db.cheslyDigest, db.deletion, async () => {
    const row = await readDigest(db)
    check(row?.last && matches(row, run))
    await save(db, { ...row, last: { ...row.last, outcome: result.parse(outcome) } }, active)
  })
}
