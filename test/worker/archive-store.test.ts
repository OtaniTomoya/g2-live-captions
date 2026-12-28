import { reset, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env as bindings } from 'cloudflare:workers'
import { afterEach, expect, it } from 'vitest'
import { archiveIndex, sealedBytes } from '../../src/archive-protocol'
import worker, { type Env } from '../../worker/archive'

const env = bindings as unknown as { AUDIO: DurableObjectNamespace } & Env
const stub = () => env.AUDIO.getByName('owner')
const site = 'https://audio.invalid/audio'
let ip = 0
function send(cmd: unknown, body?: Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}, url = site) {
  return worker.fetch(
    new Request(url, {
      method: 'POST',
      headers: {
        Origin: 'https://app.invalid',
        'CF-Connecting-IP': '192.0.2.' + (++ip % 240),
        'x-archive-key': env.ARCHIVE_KEY,
        'x-archive-command': JSON.stringify(cmd),
        ...(body && { 'Content-Type': 'application/octet-stream' }),
        ...headers,
      },
      ...(body && { body }),
    }),
    env,
  )
}
const list = async () => archiveIndex.parse(await (await send({ op: 'list' })).json())
async function open(group: string = crypto.randomUUID()) {
  const revision = (await list()).revision
  const cmd = { op: 'open', group, days: 1, revision }
  const result = await send(cmd)
  expect(result.status).toBe(201)
  const { interval } = (await result.json()) as { interval: string }
  return { interval, group, cmd }
}
afterEach(async () => {
  await reset()
})
it('serializes opens and appends, allows exact retries and rejects gaps or conflicts', async () => {
  const { interval, cmd } = await open()
  expect((await send(cmd)).status).toBe(412)
  const append = { op: 'append', interval, seq: 0, samples: 32000 }
  const payload = new Uint8Array(sealedBytes(32000)).fill(7)
  expect((await send({ ...append, seq: 1 }, payload)).status).toBe(409)
  const results = await Promise.all([send(append, payload), send(append, payload)])
  expect(results.map((r) => r.status)).toEqual([204, 204])
  expect((await send(append, payload.slice().fill(4))).status).toBe(409)
  const short = { ...append, seq: 1, samples: 8 }
  expect((await send(short, new Uint8Array(sealedBytes(8)))).status).toBe(204)
  expect((await send({ ...append, seq: 2 }, payload)).status).toBe(409)
  const seal = { op: 'seal', interval, seq: 2 }
  const end = new Uint8Array(sealedBytes(0))
  expect((await send(seal, end)).status).toBe(204)
  expect((await send(seal, end)).status).toBe(204)
  expect((await send({ ...append, seq: 2 }, payload)).status).toBe(409)
  expect((await list()).intervals[0]).toMatchObject({ blocks: 2, samples: 32008, complete: 1 })
  expect(await (await send({ op: 'read', interval, seq: 0 })).arrayBuffer()).toEqual(payload.buffer)
  expect(await (await send({ op: 'read', interval, seq: 2 })).arrayBuffer()).toEqual(end.buffer)
})
it.each(['remove', 'wipe'])('prevents recreation after %s even when requests arrive late', async (op) => {
  const { interval, group, cmd } = await open()
  const revision = (await list()).revision
  const append = { op: 'append', interval, seq: 0, samples: 10 }
  const payload = new Uint8Array(sealedBytes(10))
  expect((await send(append, payload)).status).toBe(204)
  const remove = { op, revision, ...(op === 'remove' && { group }) }
  expect((await send(remove)).status).toBe(204)
  expect((await send({ ...cmd, revision })).status).toBe(412)
  expect((await send(append, payload)).status).toBe(404)
  expect((await list()).intervals).toEqual([])
  expect(
    await runInDurableObject(stub(), (_, ctx) => ctx.storage.sql.exec('SELECT 1 FROM chunks').toArray().length),
  ).toBe(0)
  await open()
  expect((await send(remove)).status).toBe(412)
  expect((await list()).intervals).toHaveLength(1)
})
it('rearms early alarms, enforces expiry on access and revokes intervals on clock rollback', async () => {
  const a = await open()
  const b = await open()
  expect(await runDurableObjectAlarm(stub())).toBe(true)
  expect((await list()).intervals).toHaveLength(2)
  await runInDurableObject(stub(), (_, ctx) => {
    ctx.storage.sql.exec('UPDATE recordings SET expires=0 WHERE interval=?', a.interval)
  })
  expect((await list()).intervals.map((r) => r.interval)).toEqual([b.interval])
  await runInDurableObject(stub(), (_, ctx) => {
    ctx.storage.sql.exec('UPDATE recordings SET created=created+60000')
  })
  expect(await runDurableObjectAlarm(stub())).toBe(true)
  expect(
    await runInDurableObject(stub(), (_, ctx) => ctx.storage.sql.exec('SELECT 1 FROM recordings').toArray().length),
  ).toBe(0)
})
it('enforces duration across intervals and ownership-wide quota', async () => {
  const { group } = await open()
  const { interval } = await open(group)
  const second = await open()
  const payload = new Uint8Array(sealedBytes(1))
  const add = (id: string) => send({ op: 'append', interval: id, seq: 0, samples: 1 }, payload)
  await runInDurableObject(stub(), (_, ctx) => {
    ctx.storage.sql.exec('UPDATE recordings SET samples=57600000 WHERE gid=? AND interval!=?', group, interval)
  })
  expect((await add(interval)).status).toBe(409)
  expect((await add(second.interval)).status).toBe(204)
  await runInDurableObject(stub(), (_, ctx) => {
    ctx.storage.sql.exec('UPDATE recordings SET samples=57600000 WHERE interval=?', second.interval)
  })
  expect((await add((await open()).interval)).status).toBe(409)
})
it('rejects wrong destinations and credentials before accessing storage', async () => {
  for (const headers of [
    { Origin: 'null' },
    { Origin: 'https://other.invalid' },
    { Cookie: 'x=y' },
    { Authorization: 'Bearer x' },
    { 'x-archive-key': env.ARCHIVE_KEY.replace('g2ac_', 'g2ar_') },
  ]) {
    const r = await send({ op: 'list' }, undefined, headers)
    expect(r.status).toBe(403)
    expect(await r.text()).toBe('')
    expect(r.headers.get('Cache-Control')).toBe('no-store')
  }
  expect((await send({ op: 'list' }, undefined, {}, site + '?q=1')).status).toBe(403)
  expect((await send({ op: 'list', key: 'extra' })).status).toBe(400)
  expect((await send({ op: 'list' }, new Uint8Array(1))).status).toBe(400)
  expect(
    (await send({ op: 'append', interval: crypto.randomUUID(), seq: 0, samples: 1 }, new Uint8Array(39))).status,
  ).toBe(400)
})
it('accepts only the configured app preflight without credentialed CORS', async () => {
  const preflight = (fields: string) =>
    worker.fetch(
      new Request(site, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://app.invalid',
          'CF-Connecting-IP': '192.0.2.50',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': fields,
        },
      }),
      env,
    )
  const r = await preflight('Content-Type, X-Archive-Key, X-Archive-Command')
  expect(r.status).toBe(204)
  expect(r.headers.get('Access-Control-Allow-Origin')).toBe('https://app.invalid')
  expect(r.headers.has('Access-Control-Allow-Credentials')).toBe(false)
  expect((await preflight('Authorization, X-Archive-Key, X-Archive-Command')).status).toBe(403)
  expect((await preflight('X-Archive-Command')).status).toBe(403)
})
it('limits empty intervals and serializes two open requests for one revision', async () => {
  const revision = (await list()).revision
  const group = crypto.randomUUID()
  const start = { op: 'open', revision, group, days: 1 }
  const both = await Promise.all([send(start), send(start)])
  expect(both.map((r) => r.status).sort()).toEqual([201, 412])
  await runInDurableObject(stub(), (_, ctx) => {
    const now = Date.now()
    for (let i = 1; i < 120; i++)
      ctx.storage.sql.exec(
        'INSERT INTO recordings(interval,gid,created,expires) VALUES(?,?,?,?)',
        crypto.randomUUID(),
        group,
        now,
        now + 86400000,
      )
  })
  expect((await send({ ...start, revision: (await list()).revision })).status).toBe(409)
  expect((await list()).intervals).toHaveLength(120)
})
it('checks size and sequencing before closing and rejects mismatched final seals', async () => {
  const { interval } = await open()
  const seal = { op: 'seal', interval, seq: 0 }
  const payload = new Uint8Array(sealedBytes(0))
  expect((await send(seal, payload)).status).toBe(409)
  const append = { op: 'append', interval, seq: 0, samples: 1 }
  expect((await send(append, payload)).status).toBe(400)
  expect((await send(append, new Uint8Array(sealedBytes(1)))).status).toBe(204)
  expect((await send({ ...seal, seq: 1 }, payload)).status).toBe(204)
  expect((await send({ ...seal, seq: 1 }, payload.fill(1))).status).toBe(409)
  expect((await send({ ...append, seq: 1 }, new Uint8Array(sealedBytes(1)))).status).toBe(409)
})
it('invalidates delayed opens even when the removed group has not arrived', async () => {
  const { revision } = await list()
  const group = crypto.randomUUID()
  expect((await send({ op: 'remove', revision, group })).status).toBe(204)
  expect((await send({ op: 'open', revision, group, days: 1 })).status).toBe(412)
  expect((await list()).intervals).toHaveLength(0)
})
it('drops only expired intervals and ciphertext, and keeps the earliest alarm even after a later open', async () => {
  const { interval, group } = await open()
  const first = (await list()).intervals[0]!
  const second = await open(group)
  const later = await list()
  const alarm = () => runInDurableObject(stub(), (_, ctx) => ctx.storage.getAlarm())
  expect(await alarm()).toBe(first.expires)
  const body = new Uint8Array(sealedBytes(3))
  for (const id of [interval, second.interval]) {
    expect((await send({ op: 'append', interval: id, seq: 0, samples: 3 }, body)).status).toBe(204)
  }
  await runInDurableObject(stub(), (_, ctx) => {
    ctx.storage.sql.exec('UPDATE recordings SET expires=0 WHERE interval=?', interval)
  })
  expect(await runDurableObjectAlarm(stub())).toBe(true)
  expect(await alarm()).toBe(later.intervals.find((r) => r.interval === second.interval)?.expires)
  expect((await send({ op: 'read', interval, seq: 0 })).status).toBe(404)
  expect((await send({ op: 'read', interval: second.interval, seq: 0 })).status).toBe(200)
  expect((await list()).revision).not.toBe(later.revision)
  expect(
    await runInDurableObject(stub(), (_, ctx) => ctx.storage.sql.exec('SELECT interval FROM chunks').toArray()),
  ).toEqual([{ interval: second.interval }])
})
it('refuses to open outside the retention period or after exhausting the owner interval limit', async () => {
  const revision = (await list()).revision
  const group = crypto.randomUUID()
  for (const days of [0, -1, 31, 1.5]) {
    expect((await send({ op: 'open', group, revision, days })).status).toBe(400)
  }
  await runInDurableObject(stub(), (_, ctx) => {
    const now = Date.now()
    ctx.storage.transactionSync(() => {
      for (let i = 0; i < 360; i++)
        ctx.storage.sql.exec(
          'INSERT INTO recordings(interval,gid,created,expires) VALUES(?,?,?,?)',
          crypto.randomUUID(),
          crypto.randomUUID(),
          now,
          now + 86400000,
        )
    })
  })
  expect((await send({ op: 'open', group, revision, days: 30 })).status).toBe(409)
  expect((await list()).intervals).toHaveLength(360)
})

it('uses the same group for deletion and quota across UUID spellings', async () => {
  const group = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const { interval } = await open(group)
  const upper = group.toUpperCase()
  await runInDurableObject(stub(), (_, ctx) => {
    ctx.storage.sql.exec('UPDATE recordings SET samples=57600000')
  })
  const second = await open(upper)
  const append = { op: 'append', interval: second.interval, seq: 0, samples: 1 }
  const payload = new Uint8Array(sealedBytes(1))
  expect((await send(append, payload)).status).toBe(409)
  await runInDurableObject(stub(), (_, ctx) => {
    ctx.storage.sql.exec('UPDATE recordings SET samples=0 WHERE interval=?', interval)
  })
  expect((await send({ op: 'remove', group: upper, revision: (await list()).revision })).status).toBe(204)
  expect.soft((await list()).intervals).toEqual([])
  expect((await send({ ...append, interval }, payload)).status).toBe(404)
})
