import type { DurableObjectNamespace, DurableObjectState, RateLimit } from '@cloudflare/workers-types'
import {
  type BackupCommand,
  backupCommand,
  backupCredentialSchema,
  backupGenerations,
  backupLifetime,
} from '../../src/backup-protocol'
import { privateStorage } from '../private-storage'

export interface Env {
  APP_ORIGIN: string
  SERVICE_ORIGIN: string
  BACKUP_KEY: string
  BACKUPS: DurableObjectNamespace
  RATE: RateLimit
}
const fail = (status: number) => new Response(null, { status })
export default privateStorage<Env, BackupCommand>({
  path: '/backup',
  namespace: 'backup',
  key: (e) => e.BACKUP_KEY,
  store: (e) => e.BACKUPS,
  credential: backupCredentialSchema,
  command: backupCommand,
  bytes: (c) => (c.op === 'put' ? c.size : undefined),
})
type Generation = { id: string; base: string; created: number; expires: number; size: number }
const chunkSize = 1024 * 1024
export class SnapshotStore {
  constructor(private ctx: DurableObjectState) {
    const sql = ctx.storage.sql
    sql.exec(
      'CREATE TABLE IF NOT EXISTS control(id INTEGER PRIMARY KEY CHECK(id=1), revision TEXT NOT NULL, checked INTEGER NOT NULL)',
    )
    sql.exec('INSERT OR IGNORE INTO control VALUES(1,?,0)', crypto.randomUUID())
    sql.exec(
      'CREATE TABLE IF NOT EXISTS generations(id TEXT PRIMARY KEY,base TEXT NOT NULL,created INTEGER NOT NULL,expires INTEGER NOT NULL,size INTEGER NOT NULL)',
    )
    sql.exec(
      'CREATE TABLE IF NOT EXISTS chunks(id TEXT REFERENCES generations(id) ON DELETE CASCADE,seq INTEGER NOT NULL,sealed BLOB NOT NULL,PRIMARY KEY(id,seq))',
    )
  }
  private rotate() {
    this.ctx.storage.sql.exec('UPDATE control SET revision=?', crypto.randomUUID())
  }
  private expire(now: number) {
    const storage = this.ctx.storage
    const sql = storage.sql
    return storage.transactionSync(() => {
      const { checked } = sql.exec<{ checked: number }>('SELECT checked FROM control').one()
      const high = Math.max(checked, now)
      if (sql.exec('DELETE FROM generations WHERE expires<=?', high).rowsWritten) this.rotate()
      if (high > checked) sql.exec('UPDATE control SET checked=?', high)
      return {
        rollback: now < checked,
        next: sql.exec<{ at: number | null }>('SELECT min(expires) at FROM generations').one().at,
      }
    })
  }
  async alarm() {
    const { next } = this.expire(Date.now())
    if (next !== null) await this.ctx.storage.setAlarm(next)
  }
  async fetch(req: Request) {
    const cmd = backupCommand.parse(JSON.parse(req.headers.get('command')!))
    const data = await req.arrayBuffer()
    const storage = this.ctx.storage
    const sql = storage.sql
    return this.ctx.blockConcurrencyWhile(async () => {
      try {
        const now = Date.now()
        const { next, rollback } = this.expire(now)
        const { revision } = sql.exec<{ revision: string }>('SELECT revision FROM control').one()
        if (cmd.op === 'list')
          return Response.json({
            revision,
            generations: sql.exec<Generation>('SELECT * FROM generations ORDER BY created DESC,id').toArray(),
          })
        if (cmd.revision !== revision) return fail(412)
        if (cmd.op === 'wipe' || cmd.op === 'remove') {
          storage.transactionSync(() => {
            if (cmd.op === 'wipe') sql.exec('DELETE FROM generations')
            else sql.exec('DELETE FROM generations WHERE id=?', cmd.id)
            this.rotate()
          })
          return fail(204)
        }
        const row = sql.exec<Generation>('SELECT * FROM generations WHERE id=?', cmd.id).toArray()[0]
        if (cmd.op === 'read') {
          if (!row) return fail(404)
          const out = new Uint8Array(row.size)
          let offset = 0
          for (const { sealed, seq } of sql.exec<{ sealed: ArrayBuffer; seq: number }>(
            'SELECT seq,sealed FROM chunks WHERE id=? ORDER BY seq',
            row.id,
          )) {
            if (seq * chunkSize !== offset || sealed.byteLength !== Math.min(chunkSize, row.size - offset))
              return fail(503)
            out.set(new Uint8Array(sealed), offset)
            offset += sealed.byteLength
          }
          return offset === row.size ? new Response(out) : fail(503)
        }
        if (rollback) return fail(503)
        if (row || data.byteLength !== cmd.size) return fail(409)
        const expires = now + backupLifetime
        await storage.setAlarm(Math.min(next ?? expires, expires))
        return storage.transactionSync(() => {
          if (sql.exec<{ n: number }>('SELECT count(*) n FROM generations').one().n >= backupGenerations)
            return fail(409)
          sql.exec('INSERT INTO generations VALUES(?,?,?,?,?)', cmd.id, revision, now, expires, cmd.size)
          for (let i = 0; i < cmd.size; i += chunkSize)
            sql.exec('INSERT INTO chunks VALUES(?,?,?)', cmd.id, i / chunkSize, data.slice(i, i + chunkSize))
          this.rotate()
          return fail(201)
        })
      } catch {
        return fail(503)
      }
    })
  }
}
