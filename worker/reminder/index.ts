import type { DurableObjectState } from '@cloudflare/workers-types'
import { z } from 'zod'
import { type MailEnv, mailPin, mailRoute } from '../mail'
export type Env = MailEnv
const day = 86400000
const grace = 60000
const id = z.string().regex(/^[0-9a-f]{32}$/)
const key = z.string().regex(/^g2rm_[A-Za-z0-9_-]{43}$/)
const timestamp = z
  .string()
  .regex(/^\d{13}$/)
  .transform(Number)
const device = z.strictObject({ generation: id })
const item = device.extend({ id })
const commands = z.discriminatedUnion('action', [
  device.extend({ action: z.literal('erase') }),
  item.extend({ action: z.literal('cancel') }),
  item.extend({ action: z.literal('status') }),
  item.extend({
    action: z.literal('register'),
    at: timestamp,
    issued: timestamp,
    title: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .refine((t) => Array.from(t).length <= 80 && !/[\p{C}\p{Zl}\p{Zp}]|g2rm_/u.test(t)),
  }),
])
type Command = z.infer<typeof commands>
const fingerprint = (env: Env) => mailPin(env, key)
export default mailRoute('/reminders', key, commands, fingerprint)
export async function deliver(env: Pick<Env, 'MAIL' | 'MAIL_FROM' | 'MAIL_TO'>, title: string) {
  await env.MAIL.send({ from: env.MAIL_FROM, to: env.MAIL_TO, subject: '時刻指定の通知', text: title })
}
type Job = { generation: string; id: string; due: number; title: string; config: string }
export class ReminderQueue {
  constructor(
    private ctx: DurableObjectState,
    private env: Env,
  ) {
    const sql = ctx.storage.sql
    sql.exec(
      'CREATE TABLE IF NOT EXISTS jobs(generation TEXT,id TEXT,due INTEGER,state TEXT,title TEXT,config TEXT,PRIMARY KEY(generation,id))',
    )
    sql.exec('CREATE TABLE IF NOT EXISTS blocked(generation TEXT PRIMARY KEY,expires INTEGER,result TEXT)')
    sql.exec('CREATE TABLE IF NOT EXISTS usage(accepted INTEGER)')
  }
  private clean(now: number) {
    const sql = this.ctx.storage.sql
    sql.exec("DELETE FROM jobs WHERE state!='waiting' AND due<=?", now)
    sql.exec('DELETE FROM blocked WHERE expires<=?', now)
    sql.exec('DELETE FROM usage WHERE accepted<=?', now - day)
  }
  private arm() {
    const storage = this.ctx.storage
    const { next } = storage.sql
      .exec<{ next: number | null }>(
        'SELECT min(t) AS next FROM (SELECT due AS t FROM jobs UNION ALL SELECT expires FROM blocked UNION ALL SELECT accepted+86400000 FROM usage)',
      )
      .one()
    return next === null ? storage.deleteAlarm() : storage.setAlarm(Math.max(Date.now() + 1, next))
  }
  private apply(cmd: Command, config: string) {
    const sql = this.ctx.storage.sql
    const now = Date.now()
    this.clean(now)
    sql.exec(
      "UPDATE jobs SET state='disabled',title=NULL,config=NULL,due=? WHERE state='waiting' AND config<>?",
      now + day,
      config,
    )
    const g = cmd.generation
    const blocked = sql.exec<{ result: string }>('SELECT result FROM blocked WHERE generation=?', g).toArray()[0]
    if (blocked) return blocked.result
    if (cmd.action === 'erase') {
      const claimed = sql
        .exec("SELECT 1 FROM jobs WHERE generation=? AND state IN ('unknown','accepted') LIMIT 1", g)
        .toArray().length
      sql.exec('DELETE FROM jobs WHERE generation=?', g)
      const result = claimed ? 'late' : 'erased'
      sql.exec('INSERT INTO blocked VALUES(?,?,?)', g, now + (claimed ? day : 121000), result)
      return result
    }
    const old = sql
      .exec<{ state: string }>('SELECT state FROM jobs WHERE generation=? AND id=?', g, cmd.id)
      .toArray()[0]?.state
    if (cmd.action === 'status') return old ?? 'missing'
    if (cmd.action === 'cancel') {
      if (old && old !== 'waiting') return old
      const result = old ? 'cancelled' : 'missing'
      sql.exec('INSERT OR REPLACE INTO jobs VALUES(?,?,?,?,NULL,NULL)', g, cmd.id, now + 121000, result)
      return result
    }
    if (old) return old
    if (Math.abs(cmd.issued - now) > grace || cmd.at <= now || cmd.at > now + 365 * day) return 'invalid'
    if (
      (sql.exec('SELECT count(*) AS n FROM usage').one().n as number) >= 50 ||
      (sql.exec("SELECT count(*) AS n FROM jobs WHERE state='waiting'").one().n as number) >= 50
    )
      return 'limit'
    sql.exec("INSERT INTO jobs VALUES(?,?,?,'waiting',?,?)", g, cmd.id, cmd.at + grace, cmd.title, config)
    sql.exec('INSERT INTO usage VALUES(?)', now)
    return 'waiting'
  }
  async fetch(req: Request) {
    const { cmd, config } = (await req.json()) as { cmd: Command; config: string }
    if (!cmd || config !== (await fingerprint(this.env))) return new Response(null, { status: 409 })
    const state = this.ctx.storage.transactionSync(() => this.apply(cmd, config))
    await this.arm()
    return Response.json({ state })
  }
  async send(title: string) {
    await deliver(this.env, title)
  }
  async alarm() {
    const { storage } = this.ctx
    const { sql } = storage
    const now = Date.now()
    const job = storage.transactionSync(() => {
      this.clean(now)
      const row = sql
        .exec<Job>(
          "SELECT generation,id,due,title,config FROM jobs WHERE state='waiting' AND due<=? ORDER BY due,id LIMIT 1",
          now,
        )
        .toArray()[0]
      if (row)
        sql.exec(
          "UPDATE jobs SET state='unknown',due=?,title=NULL,config=NULL WHERE generation=? AND id=?",
          now + day,
          row.generation,
          row.id,
        )
      return row
    })
    await this.arm()
    if (!job) return
    // Commit the claim before the external side effect. A lost answer must never cause a second send.
    await storage.sync()
    let state = 'expired'
    if (now - (job.due - grace) <= 3600000) {
      state = 'disabled'
      try {
        if ((await fingerprint(this.env)) === job.config) {
          state = 'unknown'
          await this.send(job.title)
          state = 'accepted'
        }
      } catch {}
    }
    sql.exec("UPDATE jobs SET state=? WHERE generation=? AND id=? AND state='unknown'", state, job.generation, job.id)
  }
}
