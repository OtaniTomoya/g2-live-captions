import type { DurableObjectState } from '@cloudflare/workers-types'
import { z } from 'zod'
import { digestKey as key, morningDay, digestTitle as title } from '../../src/digest-wire'
import { type MailEnv, mailPin, mailRoute } from '../mail'

export interface Env extends MailEnv {
  ZONE: string
}
const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('inspect') }),
  z.strictObject({
    action: z.literal('deliver'),
    pin: z.base64().length(44),
    day: z.iso.date(),
    issued: z.string().regex(/^\d{13}$/),
    partial: z.enum(['yes', 'no']),
    items: z.string().transform((s) => z.array(title).max(5).parse(JSON.parse(s))),
  }),
])
type Delivery = Extract<z.infer<typeof command>, { action: 'deliver' }>
const fingerprint = (env: Env) => {
  if (!/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*$/.test(env.ZONE)) throw Error()
  new Intl.DateTimeFormat('en', { timeZone: env.ZONE })
  return mailPin(env, key, [env.ZONE])
}
export default mailRoute('/digest', key, command, fingerprint, true)
function fresh(cmd: Delivery, zone: string, now: number) {
  if (Math.abs(now - Number(cmd.issued)) > 60000) return false
  return cmd.day === morningDay(zone, now)
}
export async function deliver(env: MailEnv, cmd: Delivery) {
  const lines = [
    '朝の確認事項（AIによる候補です。原文をご確認ください）',
    cmd.day,
    cmd.partial === 'yes' ? '一部のみ確認しました。' : '対象は許可した受信箱の直近のやり取りです。',
    ...(cmd.items.length ? cmd.items.map((t) => '・' + t) : ['確認した範囲で候補はありません。']),
  ]
  await env.MAIL.send({ from: env.MAIL_FROM, to: env.MAIL_TO, subject: '朝の確認事項', text: lines.join('\n') })
}
export class DigestQueue {
  constructor(
    private ctx: DurableObjectState,
    private env: Env,
  ) {
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS claim (id INTEGER PRIMARY KEY, day TEXT, at_ms INTEGER)')
  }
  async send(cmd: Delivery) {
    await deliver(this.env, cmd)
  }
  async fetch(req: Request) {
    const { cmd, config } = (await req.json()) as { cmd: z.infer<typeof command>; config: string }
    if (config !== (await fingerprint(this.env))) return new Response(null, { status: 409 })
    if (cmd.action === 'inspect') return Response.json({ pin: config, zone: this.env.ZONE })
    const now = Date.now()
    if (cmd.pin !== config || !fresh(cmd, this.env.ZONE, now)) return Response.json({ state: 'expired' })
    const storage = this.ctx.storage
    const claimed = storage.transactionSync(() => {
      const previous = storage.sql
        .exec<{ day: string; at_ms: number }>('SELECT day,at_ms FROM claim WHERE id=1')
        .toArray()[0]
      if (previous && (previous.day >= cmd.day || now - previous.at_ms < 64800000)) return false
      storage.sql.exec('INSERT OR REPLACE INTO claim VALUES(1,?,?)', cmd.day, now)
      return true
    })
    if (!claimed) return Response.json({ state: 'blocked' })
    await storage.sync()
    if (!fresh(cmd, this.env.ZONE, Date.now())) return Response.json({ state: 'expired' })
    try {
      await this.send(cmd)
      return Response.json({ state: 'accepted' })
    } catch {
      return Response.json({ state: 'unknown' })
    }
  }
}
