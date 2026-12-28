import { reset, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env as bindings } from 'cloudflare:workers'
import { afterEach, expect, it } from 'vitest'
import { backupGenerations, backupLifetime, backupLimit, backupList } from '../../src/backup-protocol'
import worker, { type Env } from '../../worker/backup'

const env = bindings as unknown as { BACKUPS: DurableObjectNamespace } & Env
const stub = () => env.BACKUPS.getByName('owner')
let ip = 0
function send(
  command: unknown,
  body?: Uint8Array<ArrayBuffer>,
  headers: Record<string, string> = {},
  url = 'https://backup.invalid/backup',
) {
  return worker.fetch(
    new Request(url, {
      method: 'POST',
      headers: {
        Origin: 'https://app.invalid',
        'CF-Connecting-IP': '192.0.2.' + (++ip % 240),
        'x-backup-key': env.BACKUP_KEY,
        'x-backup-command': JSON.stringify(command),
        ...(body && { 'Content-Type': 'application/octet-stream' }),
        ...headers,
      },
      ...(body && { body }),
    }),
    env,
  )
}
const list = async () => backupList.parse(await (await send({ op: 'list' })).json())
const put = async (size = 40) => ({ op: 'put', id: crypto.randomUUID(), size, revision: (await list()).revision })
afterEach(async () => {
  await reset()
})
it('isolates service credentials, paths and origins', async () => {
  for (const headers of [
    { 'x-backup-key': env.BACKUP_KEY.replace('g2bc_', 'g2ac_') },
    { Origin: 'https://wrong.invalid' },
    { Cookie: 'example' },
    { Authorization: 'example' },
  ]) {
    expect((await send({ op: 'list' }, undefined, headers)).status).toBe(403)
  }
  expect((await send({ op: 'list' }, undefined, {}, 'https://backup.invalid/backup?other')).status).toBe(403)
})
it('rejects wrong or missing lengths without advancing revision', async () => {
  const cmd = await put()
  for (const data of [undefined, new Uint8Array(39), new Uint8Array(41)]) expect((await send(cmd, data)).ok).toBe(false)
  expect((await send({ ...cmd, size: backupLimit + 29 }, new Uint8Array(40))).status).toBe(400)
  expect(await list()).toEqual({ revision: cmd.revision, generations: [] })
})
it('reads a complete maximum envelope across SQL rows', async () => {
  const cmd = await put(backupLimit + 28)
  const body = new Uint8Array(cmd.size)
  for (let i = 0; i < body.length; i += 1048576) body[i] = i / 1048576 + 1
  body[body.length - 1] = 99
  expect((await send(cmd, body)).status).toBe(201)
  const { generations, revision } = await list()
  const row = generations[0]!
  expect(row).toMatchObject({ id: cmd.id, base: cmd.revision, size: body.length })
  expect(row.expires - row.created).toBe(backupLifetime)
  const response = await send({ op: 'read', id: cmd.id, revision })
  expect(response.status).toBe(200)
  expect(await crypto.subtle.digest('SHA-256', await response.arrayBuffer())).toEqual(
    await crypto.subtle.digest('SHA-256', body),
  )
})
it.each(['remove', 'wipe'])('blocks stale writes after %s and deletes every chunk', async (op) => {
  const cmd = await put()
  const body = new Uint8Array(cmd.size)
  const results = await Promise.all([send(cmd, body), send({ ...cmd, id: crypto.randomUUID() }, body)])
  expect(results.map((r) => r.status).sort()).toEqual([201, 412])
  const { revision, generations } = await list()
  const id = generations[0]!.id
  expect((await send({ op, revision, ...(op === 'remove' && { id }) })).status).toBe(204)
  expect((await send({ ...cmd, revision }, body)).status).toBe(412)
  expect((await list()).generations).toEqual([])
  await runInDurableObject(stub(), (_, ctx) => {
    expect(ctx.storage.sql.exec('SELECT * FROM chunks').toArray()).toHaveLength(0)
  })
})
it('does not evict previous generations when full', async () => {
  for (let i = 0; i < backupGenerations; i++) expect((await send(await put(), new Uint8Array(40))).status).toBe(201)
  const full = await list()
  expect((await send(await put(), new Uint8Array(40))).status).toBe(409)
  expect(await list()).toEqual(full)
})
it('purges on alarm and reschedules without any client request', async () => {
  const cmd = await put()
  expect((await send(cmd, new Uint8Array(40))).status).toBe(201)
  const later = await put()
  expect((await send(later, new Uint8Array(40))).status).toBe(201)
  const { revision } = await list()
  const next = Date.now() + 86400000
  await runInDurableObject(stub(), (_, ctx) => {
    ctx.storage.sql.exec('UPDATE generations SET expires=CASE WHEN id=? THEN 0 ELSE ? END', cmd.id, next)
  })
  expect(await runDurableObjectAlarm(stub())).toBe(true)
  await runInDurableObject(stub(), async (_, ctx) => {
    const { sql } = ctx.storage
    expect(sql.exec('SELECT id FROM generations').toArray()).toEqual([{ id: later.id }])
    expect(sql.exec('SELECT id FROM chunks').toArray()).toEqual([{ id: later.id }])
    expect(sql.exec('SELECT revision FROM control').one().revision).not.toBe(revision)
    expect(await ctx.storage.getAlarm()).toBe(next)
  })
})
it('rejects an expired generation even if its alarm is late', async () => {
  const cmd = await put()
  expect((await send(cmd, new Uint8Array(40))).status).toBe(201)
  const { revision } = await list()
  await runInDurableObject(stub(), (_, ctx) => {
    ctx.storage.sql.exec('UPDATE generations SET expires=0')
  })
  expect((await send({ op: 'read', id: cmd.id, revision })).status).toBe(412)
  expect((await list()).generations).toEqual([])
})
it('keeps unexpired data on clock rollback and rejects new uploads', async () => {
  const cmd = await put()
  expect((await send(cmd, new Uint8Array(cmd.size))).status).toBe(201)
  const before = await list()
  await runInDurableObject(stub(), (_, ctx) => {
    ctx.storage.sql.exec('UPDATE control SET checked=?', Date.now() + 86400000)
  })
  expect((await send(await put(), new Uint8Array(40))).status).toBe(503)
  expect(await list()).toEqual(before)
})
it('rolls back the manifest and first chunk if the second chunk fails', async () => {
  const cmd = await put(1048577)
  await runInDurableObject(stub(), (_, ctx) => {
    ctx.storage.sql.exec(
      "CREATE TRIGGER reject_chunk BEFORE INSERT ON chunks WHEN NEW.seq=1 BEGIN SELECT RAISE(ABORT, 'synthetic'); END",
    )
  })
  const response = await send(cmd, new Uint8Array(cmd.size))
  expect(response.status).toBe(503)
  expect(await response.text()).toBe('')
  expect(await list()).toEqual({ revision: cmd.revision, generations: [] })
  await runInDurableObject(stub(), (_, ctx) => {
    expect(ctx.storage.sql.exec('SELECT * FROM chunks').toArray()).toHaveLength(0)
  })
})
it('never returns partial data when a chunk is absent', async () => {
  const cmd = await put()
  await send(cmd, new Uint8Array(cmd.size))
  const { revision } = await list()
  await runInDurableObject(stub(), (_, ctx) => {
    ctx.storage.sql.exec('DELETE FROM chunks')
  })
  const response = await send({ op: 'read', id: cmd.id, revision })
  expect(response.status).toBe(503)
  expect(await response.text()).toBe('')
})
it('restricts preflight to the backup headers', async () => {
  const preflight = (headers: string) =>
    worker.fetch(
      new Request('https://backup.invalid/backup', {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://app.invalid',
          'CF-Connecting-IP': '192.0.2.11',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': headers,
        },
      }),
      env,
    )
  const allowed = await preflight('X-Backup-Key, X-Backup-Command, Content-Type')
  expect(allowed.status).toBe(204)
  expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe('https://app.invalid')
  expect((await preflight('x-archive-key,x-archive-command')).status).toBe(403)
  expect((await preflight('x-backup-key,x-backup-command,authorization')).status).toBe(403)
})
