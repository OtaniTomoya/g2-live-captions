import type { DurableObjectState } from '@cloudflare/workers-types'

export type Command =
  | { action: 'start'; challenge: string }
  | { action: 'bind'; browser: string; state: string }
  | { action: 'accept'; deadline?: number; browser: string; state: string; encrypted: string; confirmation: string }
  | { action: 'cancel'; challenge: string }
  | { action: 'finish'; challenge: string; confirmation: string }

type Row = {
  challenge: string
  expires: number
  browser: string | null
  state: string | null
  encrypted: string | null
  confirmation: string | null
  guesses: number
}

// One object per pairing. Only the Worker can send commands. No awaits between test and consumption.
export class CalendarPair {
  constructor(private ctx: DurableObjectState) {}
  async fetch(req: Request) {
    const cmd = (await req.json()) as Command
    const storage = this.ctx.storage
    const sql = storage.sql
    if (cmd.action === 'start') await storage.setAlarm(Date.now() + 301000)
    const output = storage.transactionSync(() => {
      const now = Date.now()
      if (cmd.action !== 'start' && !sql.exec("SELECT name FROM sqlite_master WHERE name='pair'").toArray().length)
        return null
      if (cmd.action === 'start')
        sql.exec(
          'CREATE TABLE IF NOT EXISTS pair(id INTEGER PRIMARY KEY,challenge TEXT,expires INTEGER,browser TEXT,state TEXT,encrypted TEXT,confirmation TEXT,guesses INTEGER DEFAULT 0)',
        )
      const drop = () => sql.exec('DELETE FROM pair')
      const row = sql.exec<Row>('SELECT * FROM pair').toArray()[0]
      if (cmd.action === 'start') {
        if (row) return null
        const expires = now + 300000
        sql.exec('INSERT INTO pair(id,challenge,expires) VALUES(1,?,?)', cmd.challenge, expires)
        return { expires }
      }
      if (!row) return null
      if (row.expires <= now) {
        drop()
        return null
      }
      if (cmd.action === 'bind') {
        if (row.browser) return null
        sql.exec('UPDATE pair SET browser=?, state=?', cmd.browser, cmd.state)
        return { challenge: row.challenge }
      }
      if (cmd.action === 'accept') {
        if (row.browser !== cmd.browser || row.state !== cmd.state || row.encrypted) return null
        const expires = Math.min(row.expires, cmd.deadline ?? row.expires)
        if (!Number.isSafeInteger(expires) || expires <= now) return null
        sql.exec('UPDATE pair SET encrypted=?, confirmation=?, expires=?', cmd.encrypted, cmd.confirmation, expires)
        return { expires }
      }
      if (cmd.challenge !== row.challenge) return null
      if (cmd.action === 'cancel') {
        drop()
        return { cancelled: true }
      }
      if (cmd.action !== 'finish' || !row.encrypted || !row.state) return null
      if (cmd.confirmation !== row.confirmation) {
        if (row.guesses >= 4) drop()
        else sql.exec('UPDATE pair SET guesses=guesses+1')
        return null
      }
      drop()
      return { encrypted: row.encrypted, state: row.state, expires: row.expires }
    })
    return Response.json(output, { status: output ? 200 : 400 })
  }
  async alarm() {
    const storage = this.ctx.storage
    if (!storage.sql.exec("SELECT name FROM sqlite_master WHERE name='pair'").toArray().length) return
    const row = storage.sql.exec<{ expires: number }>('SELECT expires FROM pair').toArray()[0]
    if (row && row.expires > Date.now()) await storage.setAlarm(row.expires)
    else await storage.deleteAll()
  }
}
