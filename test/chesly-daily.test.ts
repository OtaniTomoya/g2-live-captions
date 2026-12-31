import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { currentDaily, finishDaily, readDaily, reserveDaily, setDaily } from '../src/chesly-daily'
import { AppDB, deleteAllData } from '../src/db'

let db: AppDB
const active = () => true
const grant = {
  revision: crypto.randomUUID(),
  target: 'a'.repeat(64),
  accounts: [{ id: 'acct_demo', network: 'email' }],
}
const start = +new Date(2026, 11, 20, 12)
const item = { at: start, title: '資料を送る', due: null }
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
  const { generation } = await setDaily(db, undefined, grant, active)
  return (await reserveDaily(db, generation, active))!
}
it('defaults off and blocks stale prompts and duplicate accounts', async () => {
  expect(await readDaily(db)).toBeUndefined()
  await expect(
    setDaily(db, undefined, { ...grant, accounts: [...grant.accounts, ...grant.accounts] }, active),
  ).rejects.toThrow()
  await open()
  await expect(setDaily(db, undefined, null, active)).rejects.toThrow()
})
it('atomically reserves once across views', async () => {
  const { generation } = await setDaily(db, undefined, grant, active)
  const second = new AppDB(db.name)
  try {
    const runs = await Promise.all([db, second].map((d) => reserveDaily(d, generation, active)))
    expect(runs.filter(Boolean)).toHaveLength(1)
    expect((await readDaily(db))?.last?.outcome).toBe('unknown')
  } finally {
    second.close()
  }
})
it('retains the day on revoke and regrant without reviving a run', async () => {
  const run = await open()
  const off = await setDaily(db, run.generation, null, active)
  const next = await setDaily(db, off.generation, grant, active)
  expect(await currentDaily(db, run)).toBe(false)
  expect(await currentDaily(db, { ...run, generation: next.generation })).toBe(false)
  expect(await reserveDaily(db, next.generation, active)).toBeUndefined()
  await expect(finishDaily(db, run, 'completed', [item], active)).rejects.toThrow()
})
it('commits once with normalized duplicate suppression and no evidence', async () => {
  const run = await open()
  const last = await finishDaily(db, run, 'partial', [item, { ...item, title: 'Ａ' }, { ...item, title: 'a' }], active)
  expect(last.added).toBe(2)
  expect(await db.tasks.count()).toBe(2)
  expect(JSON.stringify(await readDaily(db))).not.toContain(item.title)
  expect(await currentDaily(db, run)).toBe(false)
  await expect(finishDaily(db, run, 'completed', [], active)).rejects.toThrow()
})
it.each([-1, 300000, 86400000])('refuses a stale clock delta %s', async (delta) => {
  const run = await open()
  vi.mocked(Date.now).mockReturnValue(start + delta)
  expect(await currentDaily(db, run)).toBe(false)
  await expect(finishDaily(db, run, 'completed', [item], active)).rejects.toThrow()
})
it('rolls back a whole batch on a bad timestamp or cancellation', async () => {
  const run = await open()
  for (const at of [run.since, start + 1]) {
    await expect(finishDaily(db, run, 'completed', [item, { ...item, at }], active)).rejects.toThrow()
  }
  let valid = true
  db.tasks.hook('creating', () => {
    valid = false
  })
  await expect(finishDaily(db, run, 'completed', [item], () => valid)).rejects.toThrow()
  expect(await db.tasks.count()).toBe(0)
  expect((await readDaily(db))?.last?.outcome).toBe('unknown')
})
it('limits later runs to new timestamps and refuses clock rollback', async () => {
  const run = await open()
  vi.mocked(Date.now).mockReturnValue(start - 86400000)
  expect(await reserveDaily(db, run.generation, active)).toBeUndefined()
  vi.mocked(Date.now).mockReturnValue(start + 15 * 3600000)
  const next = (await reserveDaily(db, run.generation, active))!
  expect(next.since).toBe(start)
  await expect(finishDaily(db, next, 'completed', [item], active)).rejects.toThrow()
  await finishDaily(db, next, 'skipped', [], active)
})
it('blocks writes on wipe and invalidates old screens', async () => {
  const run = await open()
  const id = crypto.randomUUID()
  await db.deletion.put({ scope: 'all', id })
  expect(await currentDaily(db, run)).toBe(false)
  await expect(finishDaily(db, run, 'completed', [item], active)).rejects.toThrow()
  await deleteAllData(db, [], id)
  expect(await readDaily(db)).toMatchObject({ grant: null, last: null })
  await expect(setDaily(db, run.generation, grant, active)).rejects.toThrow()
})
it('captures the approved accounts before waiting on storage', async () => {
  const copy = structuredClone(grant)
  const pending = setDaily(db, undefined, copy, active)
  copy.accounts[0]!.id = 'acct_other'
  await pending
  expect((await readDaily(db))?.grant).toEqual(grant)
})
it('never exposes a reservation before its outer transaction commits', async () => {
  const { generation } = await setDaily(db, undefined, grant, active)
  await expect(db.transaction('rw', db.tables, () => reserveDaily(db, generation, active))).rejects.toThrow(
    'daily unavailable',
  )
  expect((await readDaily(db))?.last).toBeNull()
})
