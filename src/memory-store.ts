import { documentCredential, type Settings } from './config'
import type { AppDB } from './db'
import { type Candidate, type Card, type Choice, entry, type Item, plan } from './memory-merge'
import { epoch } from './notes'
import { taskFields } from './tasks'
export function safeItem(row: Item, settings: Settings) {
  if (documentCredential(row.title, settings) || (row.kind !== 'やること' && documentCredential(row.body, settings)))
    throw Error('credential')
  if (row.kind === 'やること') taskFields.parse(row)
  else entry(row.kind, row.title, row.body)
}
export type MemoryCard = Card & { id: string; version: string; updatedAt: number }
const tables = (db: AppDB) => [db.cards, db.tasks, db.noteEpoch, db.deletion]
async function snapshot(db: AppDB) {
  if (await db.deletion.get('all')) throw Error('changed')
  const generation = await epoch(db)
  const cards = await db.cards.toArray()
  const tasks = await db.tasks.toArray()
  const list: Candidate[] = [
    ...cards.map(({ id, title, body, kind }) => ({ key: 'card:' + id, item: { title, body, kind } })),
    ...tasks
      .filter((t) => t.status === 'open' || t.status === 'done')
      .map(({ id, title, category, urgent, due, status, sessionId, minuteId }) => ({
        key: 'task:' + id,
        item: { kind: 'やること' as const, title, category, urgent, due, done: status === 'done' },
        locked: sessionId !== undefined || minuteId !== undefined,
      })),
  ]
  const stamp = JSON.stringify([
    generation,
    cards.map((c) => [c.id, c.version]),
    tasks.map((t) => [t.id, t.revision, t.status]),
  ])
  return { generation, stamp, list, tasks }
}
export function preview(db: AppDB) {
  return db.transaction('r', tables(db), () => snapshot(db))
}
export function save(
  db: AppDB,
  stamp: string,
  input: Item[],
  choices: Map<number, Choice>,
  active: () => boolean,
  settings: Settings,
) {
  return db.transaction('rw', tables(db), async () => {
    const current = await snapshot(db)
    if (current.stamp !== stamp || !active()) throw Error('changed')
    if (!input.length || input.length > 500) throw Error('invalid')
    for (const item of input) safeItem(item, settings)
    const { writes, invalid } = plan(current.list, input, choices, -1)
    if (invalid || !writes.size) throw Error('invalid')
    const now = Date.now()
    for (const [key, item] of writes) {
      safeItem(item, settings)
      const fresh = key.startsWith('new:')
      const id = fresh ? crypto.randomUUID() : key.slice(5)
      if (item.kind === 'やること') {
        const { title, category, urgent, due, done } = item
        const fields = taskFields.parse({ title, category, urgent, due })
        if (fresh) await db.tasks.add({ ...fields, status: done ? 'done' : 'open', id, createdAt: now, revision: 1 })
        else {
          const row = current.tasks.find((t) => t.id === id)
          if (
            !row ||
            row.sessionId !== undefined ||
            row.minuteId !== undefined ||
            row.status !== (done ? 'done' : 'open')
          )
            throw Error('changed')
          await db.tasks.update(id, { ...fields, revision: row.revision + 1 })
        }
      } else {
        const card = { ...item, id, updatedAt: now, version: crypto.randomUUID() }
        if (fresh) await db.cards.add(card)
        else await db.cards.put(card)
      }
      if (!active()) throw Error('expired')
    }
  })
}

export function editCard(
  db: AppDB,
  before: MemoryCard,
  fields: Card | null,
  active: () => boolean,
  settings: Settings,
) {
  return db.transaction('rw', [db.cards, db.deletion], async () => {
    if (!active() || (await db.deletion.get('all')) || (await db.cards.get(before.id))?.version !== before.version)
      throw Error('changed')
    if (fields) {
      safeItem(fields, settings)
      const row = entry(before.kind, fields.title, fields.body)
      if (row.kind === 'やること') throw Error('invalid')
      await db.cards.put({ ...row, id: before.id, version: crypto.randomUUID(), updatedAt: Date.now() })
    } else await db.cards.delete(before.id)
    if (!active()) throw Error('expired')
  })
}
