import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AppDB, deleteAllData } from '../src/db'
import {
  currentDigest,
  finishDigest,
  readDigest,
  reserveDigest,
  resetMalformedDigest,
  setDigest,
} from '../src/digest-ledger'

let db: AppDB
const active = () => true
const grant = {
  service: crypto.randomUUID(),
  zone: 'Asia/Tokyo',
  revision: crypto.randomUUID(),
  target: 'a'.repeat(64),
  accounts: [{ id: 'acct_demo', network: 'email' }],
}
const hour = 3600000
const start = Date.UTC(2026, 11, 19, 21)
beforeEach(async () => {
  db = new AppDB(crypto.randomUUID())
  await db.open()
  vi.spyOn(Date, 'now').mockReturnValue(start)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await db.delete()
})
async function open() {
  const row = await setDigest(db, undefined, grant, active)
  return (await reserveDigest(db, row, active))!
}
it('defaults off, validates scope and snapshots approvals', async () => {
  expect(await readDigest(db)).toBeUndefined()
  for (const bad of [
    { zone: 'Bad/Zone' },
    { accounts: [...grant.accounts, ...grant.accounts] },
    { service: 'bad' },
    { pin: 'extra' },
  ]) {
    expect(() => setDigest(db, undefined, { ...grant, ...bad }, active)).toThrow()
  }
  const copy = structuredClone(grant)
  const pending = setDigest(db, undefined, copy, active)
  copy.accounts[0]!.id = 'acct_other'
  expect((await pending).grant).toEqual(grant)
  await expect(setDigest(db, undefined, null, active)).rejects.toThrow()
})
it('reserves once across views and leaves interrupted work uncertain', async () => {
  const row = await setDigest(db, undefined, grant, active)
  const other = new AppDB(db.name)
  try {
    const runs = await Promise.all([db, other].map((d) => reserveDigest(d, row, active)))
    expect(runs.filter(Boolean)).toHaveLength(1)
    expect(runs.find(Boolean)).toMatchObject({ day: '2026-12-20', since: start - 24 * hour })
    expect((await readDigest(db))?.last?.outcome).toBe('reserved')
  } finally {
    other.close()
  }
})
it('requires a committed reservation and rolls back on interruption', async () => {
  const row = await setDigest(db, undefined, grant, active)
  await expect(db.transaction('rw', db.tables, () => reserveDigest(db, row, active))).rejects.toThrow(
    'digest unavailable',
  )
  let valid = true
  db.cheslyDigest.hook('updating', () => {
    valid = false
  })
  await expect(reserveDigest(db, row, () => valid)).rejects.toThrow()
  expect((await readDigest(db))?.last).toBeNull()
})
it('uses approved zone, checks expiry and permits one late result', async () => {
  const row = await setDigest(db, undefined, grant, active)
  for (const time of [start - 1, start + 6 * hour]) {
    vi.mocked(Date.now).mockReturnValue(time)
    expect(await reserveDigest(db, row, active)).toBeUndefined()
  }
  vi.mocked(Date.now).mockReturnValue(start + 6 * hour - 1)
  const run = (await reserveDigest(db, row, active))!
  expect(await currentDigest(db, run)).toBe(true)
  vi.mocked(Date.now).mockReturnValue(start + 6 * hour)
  expect(await currentDigest(db, run)).toBe(false)
  await finishDigest(db, run, 'unknown', active)
  await expect(finishDigest(db, run, 'accepted', active)).rejects.toThrow()
})
it('checks clock rollback and five minutes', async () => {
  const run = await open()
  for (const delta of [-1, 300000]) {
    vi.mocked(Date.now).mockReturnValue(start + delta)
    expect(await currentDigest(db, run)).toBe(false)
  }
})
it('keeps cutoff through revocation and zone change', async () => {
  const run = await open()
  const off = await setDigest(db, run.generation, null, active)
  expect(await currentDigest(db, run)).toBe(false)
  await expect(finishDigest(db, run, 'accepted', active)).rejects.toThrow()
  const on = await setDigest(db, off.generation, { ...grant, zone: 'Pacific/Kiritimati' }, active)
  vi.mocked(Date.now).mockReturnValue(start + 19 * hour)
  const next = (await reserveDigest(db, on, active))!
  expect(next.since).toBe(start)
  expect(next.day).toBe('2026-12-21')
})
it('enforces 18h even when next morning starts sooner', async () => {
  vi.mocked(Date.now).mockReturnValue(start + 5 * hour)
  const run = await open()
  const row = await setDigest(db, run.generation, { ...grant, zone: 'Pacific/Kiritimati' }, active)
  vi.mocked(Date.now).mockReturnValue(start + 19 * hour)
  expect(await reserveDigest(db, row, active)).toBeUndefined()
  vi.mocked(Date.now).mockReturnValue(start + 23 * hour)
  expect(await reserveDigest(db, row, active)).toBeDefined()
})
it('rejects in-place grant changes before and after reservation', async () => {
  const run = await open()
  const row = (await readDigest(db))!
  await db.cheslyDigest.put({ ...row, grant: { ...grant, service: crypto.randomUUID() } })
  await expect(reserveDigest(db, row, active)).rejects.toThrow()
  expect(await currentDigest(db, run)).toBe(false)
  await expect(finishDigest(db, run, 'accepted', active)).rejects.toThrow()
})
it('fails closed during wipe and invalidates old screens', async () => {
  const run = await open()
  const id = crypto.randomUUID()
  await db.deletion.put({ scope: 'all', id })
  expect(await currentDigest(db, run)).toBe(false)
  await expect(finishDigest(db, run, 'accepted', active)).rejects.toThrow()
  await deleteAllData(db, [], id)
  expect(await readDigest(db)).toMatchObject({ grant: null, last: null })
  await expect(setDigest(db, run.generation, grant, active)).rejects.toThrow()
})
it('only resets malformed data and suppresses for a full day', async () => {
  await expect(resetMalformedDigest(db, active)).rejects.toThrow()
  await db.cheslyDigest.put({ id: 'current', generation: 'bad', grant, last: null })
  await expect(readDigest(db)).rejects.toThrow()
  const off = await resetMalformedDigest(db, active)
  expect(off.grant).toBeNull()
  const row = await setDigest(db, off.generation, { ...grant, zone: 'Pacific/Kiritimati' }, active)
  await expect(resetMalformedDigest(db, active)).rejects.toThrow()
  vi.mocked(Date.now).mockReturnValue(start + 19 * hour)
  expect(await reserveDigest(db, row, active)).toBeUndefined()
  vi.mocked(Date.now).mockReturnValue(start + 24 * hour)
  expect(await reserveDigest(db, row, active)).toBeDefined()
})
it.each(['reset', 'wipe'])('rejects stray permission rows and clears them on %s', async (action) => {
  const row = await setDigest(db, undefined, grant, active)
  await db.cheslyDigest.put({ ...row, id: 'stray' as 'current' })
  await expect(readDigest(db)).rejects.toThrow()
  await expect(reserveDigest(db, row, active)).rejects.toThrow()
  await db.cheslyDigest.delete('current')
  await expect(readDigest(db)).rejects.toThrow()
  if (action === 'wipe') await deleteAllData(db)
  else await resetMalformedDigest(db, active)
  expect(await db.cheslyDigest.toArray()).toEqual([expect.objectContaining({ id: 'current', grant: null })])
})
