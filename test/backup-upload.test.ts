import 'fake-indexeddb/auto'
import { beforeEach, expect, it, vi } from 'vitest'
import { newBackupSecret } from '../src/backup-cipher'
import { backupService } from '../src/backup-client'
import { uploadSnapshot } from '../src/backup-upload'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { AppDB } from '../src/db'
import { BACKUP_WORKERS } from '../src/providers'
import { session } from './helpers/lifecycle'

const origin = 'https://backup.invalid'
const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const auth = newBackupSecret().replace('g2bk_', 'g2bc_')
const workers = BACKUP_WORKERS as Set<string>
const send = vi.fn<typeof fetch>()
const db = new AppDB(crypto.randomUUID())
const id = crypto.randomUUID()
const revision = crypto.randomUUID()
beforeEach(async () => {
  const saved = [...workers]
  workers.clear()
  workers.add(origin)
  vi.stubGlobal('origin', 'https://app.invalid')
  vi.stubGlobal('fetch', send.mockReset())
  await db.open()
  await db.sessions.add({ ...session(id), endedAt: 100 })
  send.mockResolvedValueOnce(Response.json({ revision, generations: [] }))
  return async () => {
    workers.clear()
    for (const host of saved) workers.add(host)
    vi.unstubAllGlobals()
    await db.delete()
  }
})
async function ready() {
  const cancel = new AbortController()
  const client = backupService(origin, auth, settings, cancel.signal, () => true)
  await client.list()
  return { client, revision, cancel }
}
it('does not upload if a session was deleted during confirmation', async () => {
  const target = await ready()
  const result = uploadSnapshot(
    db,
    settings,
    () => true,
    target,
    newBackupSecret(),
    async () => {
      await db.sessions.delete(id)
      return true
    },
  )
  await expect(result).rejects.toMatchObject({ reason: 'cancelled' })
  expect(send).toHaveBeenCalledTimes(1)
})
it('aborts a pending upload on deletion but cannot assume it was rejected', async () => {
  const target = await ready()
  send.mockImplementationOnce(() => new Promise(() => {}))
  const result = uploadSnapshot(
    db,
    settings,
    () => true,
    target,
    newBackupSecret(),
    async () => true,
  )
  const outcome = expect(result).rejects.toMatchObject({ reason: 'unknown', generation: expect.any(String) })
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
  await db.sessions.delete(id)
  await outcome
  expect(send.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)
})
it('removes the change subscription after an explicit decline', async () => {
  const target = await ready()
  await expect(
    uploadSnapshot(
      db,
      settings,
      () => true,
      target,
      newBackupSecret(),
      async () => false,
    ),
  ).resolves.toBeUndefined()
  await db.sessions.delete(id)
  expect(target.cancel.signal.aborted).toBe(false)
  expect(send).toHaveBeenCalledTimes(1)
})
