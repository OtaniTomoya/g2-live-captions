import type { DurableObjectNamespace, DurableObjectState, RateLimit } from '@cloudflare/workers-types'
import {
  type ArchiveCommand,
  archiveCommand,
  archiveCredential,
  blockSamples,
  maxIntervals,
  samplesPerHour,
  sealedBytes,
} from '../../src/archive-protocol'
import { privateStorage } from '../private-storage'

export interface Env {
  APP_ORIGIN: string
  SERVICE_ORIGIN: string
  ARCHIVE_KEY: string
  AUDIO: DurableObjectNamespace
  RATE: RateLimit
}
const fail = (status: number) => new Response(null, { status })
export default privateStorage<Env, ArchiveCommand>({
  path: '/audio',
  namespace: 'archive',
  key: (e) => e.ARCHIVE_KEY,
  store: (e) => e.AUDIO,
  credential: archiveCredential,
  command: archiveCommand,
  bytes: (c) => (c.op === 'append' ? sealedBytes(c.samples) : c.op === 'seal' ? sealedBytes(0) : undefined),
})
type Entry = {
  interval: string
  gid: string
  created: number
  expires: number
  blocks: number
  samples: number
  complete: number
}
const done = () => fail(204)
export class AudioStore {
  constructor(private ctx: DurableObjectState) {
    const sql = ctx.storage.sql
    sql.exec('CREATE TABLE IF NOT EXISTS version(id INTEGER PRIMARY KEY CHECK(id=1),revision TEXT NOT NULL)')
    sql.exec('INSERT OR IGNORE INTO version VALUES(1,?)', crypto.randomUUID())
    sql.exec(
      'CREATE TABLE IF NOT EXISTS recordings(interval TEXT PRIMARY KEY,gid TEXT NOT NULL,created INTEGER NOT NULL,expires INTEGER NOT NULL,blocks INTEGER NOT NULL DEFAULT 0,samples INTEGER NOT NULL DEFAULT 0,complete INTEGER NOT NULL DEFAULT 0)',
    )
    sql.exec(
      'CREATE TABLE IF NOT EXISTS chunks(interval TEXT REFERENCES recordings(interval) ON DELETE CASCADE,seq INTEGER NOT NULL,sealed BLOB NOT NULL,PRIMARY KEY(interval,seq))',
    )
  }
  private rotate() {
    this.ctx.storage.sql.exec('UPDATE version SET revision=?', crypto.randomUUID())
  }
  private expire(now: number) {
    const storage = this.ctx.storage
    storage.transactionSync(() => {
      if (storage.sql.exec('DELETE FROM recordings WHERE created>? OR expires<=?', now, now).rowsWritten) this.rotate()
    })
  }
  private earliest() {
    return this.ctx.storage.sql.exec<{ at: number | null }>('SELECT min(expires) AS at FROM recordings').one().at
  }
  async alarm() {
    this.expire(Date.now())
    const next = this.earliest()
    if (next !== null) await this.ctx.storage.setAlarm(next)
  }
  async fetch(req: Request) {
    const cmd = archiveCommand.parse(JSON.parse(req.headers.get('command')!))
    const body = await req.arrayBuffer()
    const storage = this.ctx.storage
    const sql = storage.sql
    return this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now()
      this.expire(now)
      const { revision } = sql.exec<{ revision: string }>('SELECT revision FROM version').one()
      if ('revision' in cmd && cmd.revision !== revision) return fail(412)
      if (cmd.op === 'list') {
        const intervals = sql
          .exec<Entry>('SELECT * FROM recordings ORDER BY created,interval')
          .toArray()
          .map(({ gid, ...r }) => ({ ...r, group: gid }))
        return Response.json({ revision, intervals })
      }
      if (cmd.op === 'remove' || cmd.op === 'wipe') {
        storage.transactionSync(() => {
          if (cmd.op === 'wipe') sql.exec('DELETE FROM recordings')
          else sql.exec('DELETE FROM recordings WHERE gid=?', cmd.group)
          this.rotate()
        })
        return done()
      }
      if (cmd.op === 'open') {
        const { total, used } = sql
          .exec<{ total: number; used: number }>(
            'SELECT count(*) total,count(*) FILTER(WHERE gid=?) used FROM recordings',
            cmd.group,
          )
          .one()
        if (total >= maxIntervals || used >= 120) return fail(409)
        const interval = crypto.randomUUID()
        const expires = now + cmd.days * 86400000
        await storage.setAlarm(Math.min(this.earliest() ?? expires, expires))
        storage.transactionSync(() => {
          sql.exec(
            'INSERT INTO recordings(interval,gid,created,expires) VALUES(?,?,?,?)',
            interval,
            cmd.group,
            now,
            expires,
          )
          this.rotate()
        })
        return Response.json({ interval }, { status: 201 })
      }
      const r = sql.exec<Entry>('SELECT * FROM recordings WHERE interval=?', cmd.interval).toArray()[0]
      if (!r) return fail(404)
      if (cmd.op === 'read') {
        const chunk = sql
          .exec<{ sealed: ArrayBuffer }>('SELECT sealed FROM chunks WHERE interval=? AND seq=?', cmd.interval, cmd.seq)
          .toArray()[0]
        return chunk ? new Response(chunk.sealed) : fail(404)
      }
      if (cmd.seq < r.blocks || r.complete) {
        if ((cmd.op === 'seal') !== (cmd.seq === r.blocks && !!r.complete)) return fail(409)
        const duplicate = sql
          .exec('SELECT 1 FROM chunks WHERE interval=? AND seq=? AND sealed=?', cmd.interval, cmd.seq, body)
          .toArray().length
        return duplicate ? done() : fail(409)
      }
      if (cmd.seq !== r.blocks || (!r.blocks && cmd.op === 'seal')) return fail(409)
      if (cmd.op === 'append') {
        if (r.samples !== r.blocks * blockSamples) return fail(409)
        const { used, total } = sql
          .exec<{ used: number; total: number }>(
            'SELECT sum(samples) FILTER(WHERE gid=?) used,sum(samples) total FROM recordings',
            r.gid,
          )
          .one()
        if (used + cmd.samples > samplesPerHour || total + cmd.samples > 2 * samplesPerHour) return fail(409)
      }
      storage.transactionSync(() => {
        sql.exec('INSERT INTO chunks VALUES(?,?,?)', r.interval, cmd.seq, body)
        if (cmd.op === 'seal') sql.exec('UPDATE recordings SET complete=1 WHERE interval=?', r.interval)
        else
          sql.exec('UPDATE recordings SET blocks=blocks+1,samples=samples+? WHERE interval=?', cmd.samples, r.interval)
      })
      return done()
    })
  }
}
