import 'fake-indexeddb/auto'
import { expect, it } from 'vitest'
import { newBackupSecret, openBackup, sealBackup } from '../src/backup-cipher'
import { backupLifetime } from '../src/backup-protocol'
import { createSnapshot } from '../src/backup-snapshot'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { AppDB } from '../src/db'
import { session } from './helpers/lifecycle'

const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const revision = crypto.randomUUID()
async function fixture() {
  const db = new AppDB(crypto.randomUUID())
  const controller = new AbortController()
  const request = {
    settings,
    secret: newBackupSecret(),
    origin: 'https://backup.invalid',
    signal: controller.signal,
    active: () => true,
  }
  try {
    await db.open()
    await db.sessions.add({ ...session(crypto.randomUUID()), endedAt: 100, title: '非公開の例' })
    const { bytes } = await createSnapshot(db, settings, request.active, request.signal)
    const { cmd, envelope } = await sealBackup(request, revision, bytes)
    const created = Date.now()
    const row = { id: cmd.id, base: revision, created, expires: created + backupLifetime, size: cmd.size }
    return { request, bytes, cmd, envelope, row, controller }
  } finally {
    await db.delete()
  }
}
it('round trips an authenticated snapshot and binds the original command', async () => {
  const { request, bytes, envelope, row } = await fixture()
  expect(envelope.length).toBe(bytes.length + 28)
  expect(new TextDecoder().decode(envelope)).not.toContain('非公開の例')
  const result = await openBackup(request, row, envelope)
  expect(result.bytes).toEqual(bytes)
  expect(result.counts.sessions).toBe(1)
})
it('rejects key, origin, revision and generation mixups', async () => {
  const { request, envelope, row } = await fixture()
  for (const wrong of [
    { secret: newBackupSecret() },
    { secret: request.secret.replace('g2bk_', 'g2bc_') },
    { origin: 'https://another.invalid' },
  ])
    await expect(openBackup({ ...request, ...wrong }, row, envelope)).rejects.toMatchObject({ reason: 'invalid' })
  for (const wrong of [{ base: crypto.randomUUID() }, { id: crypto.randomUUID() }, { size: row.size - 1 }])
    await expect(openBackup(request, { ...row, ...wrong }, envelope)).rejects.toMatchObject({ reason: 'invalid' })
})
it('authenticates before reading and snapshots mutable input before awaiting', async () => {
  const { request, envelope, row, bytes } = await fixture()
  const opening = openBackup(request, row, envelope)
  envelope[12] = envelope[12]! ^ 1
  expect((await opening).bytes).toEqual(bytes)
  await expect(openBackup(request, row, envelope)).rejects.toMatchObject({ reason: 'invalid' })
  await expect(sealBackup(request, revision, new Uint8Array(60))).rejects.toMatchObject({ reason: 'invalid' })
})
it('does not return data after cancellation', async () => {
  const { request, envelope, row, controller } = await fixture()
  const result = openBackup(request, row, envelope)
  controller.abort(new Error('private example'))
  await expect(result).rejects.toMatchObject({ reason: 'cancelled', message: 'backup unavailable' })
})
