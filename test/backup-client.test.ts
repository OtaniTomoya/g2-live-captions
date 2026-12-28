import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { newBackupSecret } from '../src/backup-cipher'
import { backupService } from '../src/backup-client'
import { backupLifetime } from '../src/backup-protocol'
import { createSnapshot } from '../src/backup-snapshot'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { AppDB } from '../src/db'
import { BACKUP_WORKERS } from '../src/providers'

const origin = 'https://backup.invalid'
const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
const secret = newBackupSecret()
const auth = newBackupSecret().replace('g2bk_', 'g2bc_')
const revision = crypto.randomUUID()
const workers = BACKUP_WORKERS as Set<string>
const send = vi.fn<typeof fetch>()
const service = (key = auth, host = origin, signal = new AbortController().signal) =>
  backupService(host, key, settings, signal, () => true)
beforeEach(() => {
  const saved = [...workers]
  workers.clear()
  workers.add(origin)
  vi.stubGlobal('origin', 'https://app.invalid')
  vi.stubGlobal('fetch', send.mockReset())
  return () => {
    workers.clear()
    for (const host of saved) workers.add(host)
  }
})
afterEach(() => {
  vi.unstubAllGlobals()
})
it('binds ciphertext to the listed generation and requires relisting after mutation', async () => {
  const db = new AppDB(crypto.randomUUID())
  try {
    await db.open()
    const { bytes } = await createSnapshot(db, settings, () => true, new AbortController().signal)
    const client = service()
    send
      .mockResolvedValueOnce(Response.json({ revision, generations: [] }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
    await client.list()
    const id = await client.put(revision, secret, bytes)
    await expect(client.wipe(revision)).rejects.toMatchObject({ reason: 'changed' })
    const [url, init] = send.mock.calls[1]!
    expect(url).toBe(origin + '/backup')
    expect(init).toMatchObject({
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      method: 'POST',
      headers: { 'x-backup-key': auth },
    })
    expect(JSON.stringify(init)).not.toContain(secret)
    const body = init?.body as Uint8Array<ArrayBuffer>
    expect(body.byteLength).toBe(bytes.length + 28)
    const next = crypto.randomUUID()
    const row = { id, base: revision, size: body.length, created: 1, expires: 1 + backupLifetime }
    send
      .mockResolvedValueOnce(Response.json({ revision: next, generations: [row] }))
      .mockResolvedValueOnce(new Response(body, { headers: { 'content-type': 'application/octet-stream' } }))
    const listed = await client.list()
    listed.generations.length = 0
    await expect(client.remove(next, crypto.randomUUID())).rejects.toMatchObject({ reason: 'changed' })
    expect((await client.read(next, id, secret)).bytes).toEqual(bytes)
  } finally {
    await db.delete()
  }
})
it('rejects foreign keys and hosts before connecting', async () => {
  for (const c of [service(secret), service(auth, 'https://other.invalid')])
    await expect(c.list()).rejects.toMatchObject({ reason: 'access' })
  expect(send).not.toHaveBeenCalled()
})
it('never retries a lost delete receipt or reuses the revision', async () => {
  const c = service()
  send.mockResolvedValueOnce(Response.json({ revision, generations: [] })).mockRejectedValueOnce(Error(auth))
  const pending = c.list()
  await expect(c.list()).rejects.toMatchObject({ reason: 'busy' })
  await pending
  await expect(c.wipe(revision)).rejects.toMatchObject({ reason: 'unknown' })
  await expect(c.wipe(revision)).rejects.toMatchObject({ reason: 'changed' })
  expect(send).toHaveBeenCalledTimes(2)
})
it('revokes stale selections on conflict and never repeats an old request', async () => {
  const c = service()
  const id = crypto.randomUUID()
  const row = { id, base: crypto.randomUUID(), size: 29, created: 1, expires: 1 + backupLifetime }
  send
    .mockResolvedValueOnce(Response.json({ revision, generations: [row] }))
    .mockResolvedValueOnce(new Response(null, { status: 412 }))
  await c.list()
  await expect(c.remove(revision, id)).rejects.toMatchObject({ reason: 'changed' })
  await expect(c.wipe(revision)).rejects.toMatchObject({ reason: 'changed' })
  expect(send).toHaveBeenCalledTimes(2)
})
it('rejects oversized listings and wrong media types and forgets previous results', async () => {
  const c = service()
  const list = { revision, generations: [] }
  send.mockResolvedValueOnce(Response.json(list))
  await c.list()
  for (const r of [
    new Response(JSON.stringify(list)),
    new Response(' '.repeat(8193) + JSON.stringify(list), { headers: { 'Content-Type': 'application/json' } }),
  ]) {
    send.mockResolvedValueOnce(r)
    await expect(c.list()).rejects.toMatchObject({ reason: 'transfer' })
    await expect(c.wipe(revision)).rejects.toMatchObject({ reason: 'changed' })
  }
})
it('does not reuse credentials as recovery secrets', async () => {
  const c = service()
  send.mockResolvedValueOnce(Response.json({ revision, generations: [] }))
  await c.list()
  await expect(c.put(revision, auth.replace('g2bc_', 'g2bk_'), new Uint8Array())).rejects.toMatchObject({
    reason: 'invalid',
  })
  expect(send).toHaveBeenCalledTimes(1)
})
it('aborts pending responses and hides signal details', async () => {
  const controller = new AbortController()
  const c = service(auth, origin, controller.signal)
  send.mockImplementationOnce(() => new Promise(() => {}))
  const result = c.list()
  controller.abort(Error(secret))
  await expect(result).rejects.toMatchObject({ reason: 'cancelled', message: 'cancelled' })
  expect(send.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
})
it('rejects overlap with the recording service even at a different port', async () => {
  const { ARCHIVE_WORKERS, archiveOrigin, backupOrigin } = await import('../src/providers')
  const other = ARCHIVE_WORKERS as Set<string>
  const saved = [...other]
  other.clear()
  other.add(origin + ':8443')
  try {
    expect(archiveOrigin()).toBeUndefined()
    expect(backupOrigin()).toBeUndefined()
    await expect(service().list()).rejects.toMatchObject({ reason: 'access' })
    expect(send).not.toHaveBeenCalled()
  } finally {
    other.clear()
    for (const host of saved) other.add(host)
  }
})
it('rejects a read if ownership changes before decryption', async () => {
  const id = crypto.randomUUID()
  const row = { id, base: crypto.randomUUID(), size: 29, created: 1, expires: 1 + backupLifetime }
  let active = true
  const c = backupService(origin, auth, settings, new AbortController().signal, () => active)
  send.mockResolvedValueOnce(Response.json({ revision, generations: [row] })).mockImplementationOnce(async () => {
    active = false
    return new Response(new Uint8Array(29), { headers: { 'Content-Type': 'application/octet-stream' } })
  })
  await c.list()
  await expect(c.read(revision, id, secret)).rejects.toMatchObject({ reason: 'cancelled' })
})
it('never treats a cancellation reason as a server receipt', async () => {
  const { BackupFailure } = await import('../src/backup-client')
  const controller = new AbortController()
  const c = service(auth, origin, controller.signal)
  send
    .mockResolvedValueOnce(Response.json({ revision, generations: [] }))
    .mockImplementationOnce(() => new Promise(() => {}))
  await c.list()
  const operation = c.wipe(revision)
  controller.abort(new BackupFailure('changed', secret))
  await expect(operation).rejects.toMatchObject({ reason: 'unknown', generation: undefined })
})
it('rejects generation times beyond the device date range', async () => {
  const created = 8640000000000000
  const row = {
    id: crypto.randomUUID(),
    base: crypto.randomUUID(),
    size: 29,
    created,
    expires: created + backupLifetime,
  }
  send.mockResolvedValueOnce(Response.json({ revision, generations: [row] }))
  await expect(service().list()).rejects.toMatchObject({ reason: 'invalid' })
})

it('retains the attempted generation on a lost upload receipt and requires a fresh list', async () => {
  const db = new AppDB(crypto.randomUUID())
  try {
    await db.open()
    const { bytes } = await createSnapshot(db, settings, () => true, new AbortController().signal)
    const c = service()
    send.mockResolvedValueOnce(Response.json({ revision, generations: [] })).mockRejectedValueOnce(Error('offline'))
    await c.list()
    const failure = await c.put(revision, secret, bytes).catch((e) => e)
    const command = JSON.parse(new Headers(send.mock.calls[1]?.[1]?.headers).get('x-backup-command')!)
    expect(command).toMatchObject({ op: 'put', revision, id: expect.any(String) })
    expect(failure).toMatchObject({ reason: 'unknown', generation: command.id })
    await expect(c.put(revision, secret, bytes)).rejects.toMatchObject({ reason: 'changed' })
    expect(send).toHaveBeenCalledTimes(2)
  } finally {
    await db.delete()
  }
})

it('invalidates the list when a read sees a changed revision', async () => {
  const c = service()
  const id = crypto.randomUUID()
  const row = { id, base: crypto.randomUUID(), size: 29, created: 1, expires: 1 + backupLifetime }
  send
    .mockResolvedValueOnce(Response.json({ revision, generations: [row] }))
    .mockResolvedValueOnce(new Response(null, { status: 412 }))
  await c.list()
  await expect(c.read(revision, id, secret)).rejects.toMatchObject({ reason: 'changed' })
  await expect(c.wipe(revision)).rejects.toMatchObject({ reason: 'changed' })
  expect(send).toHaveBeenCalledTimes(2)
})

import { privateBackupRemoval } from '../src/backup-client'

it.each(['decline', 'same', 'conflict', 'repopulated', 'ok'])(
  'only confirms private removal after a rotated empty listing: %s',
  async (kind) => {
    const config = { ...settings, privateMode: true }
    const signal = new AbortController().signal
    const purge = privateBackupRemoval(origin, auth, config, signal, () => true)
    const row = {
      id: crypto.randomUUID(),
      base: crypto.randomUUID(),
      size: 29,
      created: 1,
      expires: 1 + backupLifetime,
    }
    send
      .mockResolvedValueOnce(Response.json({ revision, generations: [row] }))
      .mockResolvedValueOnce(new Response(null, { status: kind === 'conflict' ? 412 : 204 }))
      .mockResolvedValueOnce(
        Response.json({
          revision: kind === 'same' ? revision : crypto.randomUUID(),
          generations: kind === 'repopulated' ? [row] : [],
        }),
      )
    await expect(backupService(origin, auth, config, signal, () => true).list()).rejects.toMatchObject({
      reason: 'cancelled',
    })
    const confirm = vi.fn(async () => kind !== 'decline')
    const result = purge(confirm)
    if (kind === 'decline' || kind === 'ok') await expect(result).resolves.toBe(kind === 'ok')
    else await expect(result).rejects.toMatchObject({ reason: kind === 'conflict' ? 'changed' : 'unknown' })
    expect(confirm).toHaveBeenCalledWith(1)
    const ops = send.mock.calls.map((c) => JSON.parse(new Headers(c[1]?.headers).get('x-backup-command')!))
    expect(ops).toEqual([
      { op: 'list' },
      ...(kind === 'decline' ? [] : [{ op: 'wipe', revision }, ...(kind === 'conflict' ? [] : [{ op: 'list' }])]),
    ])
  },
)
