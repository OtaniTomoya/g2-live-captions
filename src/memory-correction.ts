import { liveQuery } from 'dexie'
import { documentCredential, type Settings } from './config'
import type { AppDB } from './db'
import { type Note, noteFields, noteSnapshot } from './notes'
import { TaskExpired } from './tasks'

class Conflict extends Error {}
const key = (s: string) => s.normalize('NFKC').toLowerCase().replace(/’/gu, "'").replace(/\s+/gu, ' ').trim()
export function correctionQuestion(question: string) {
  const whole = key(question)
  const q = whole.replace(/[?。!]+$/u, '').trim()
  const subject = (
    /^(?:who|what|when|where) is (.+)$/u.exec(q)?.[1] ??
    /^(.+)は(?:誰|だれ|いつ|どこ|何|なに|何時|いくら)?(?:ですか|でしたか)?$/u.exec(q)?.[1] ??
    q
  ).trim()
  return (note: Note) => {
    if (!note.correction || note.kind !== 'note') return 0
    const title = key(note.title)
    return title === whole ? 3 : title === q ? 2 : title === subject ? 1 : 0
  }
}
function fact(settings: Settings, input: string) {
  const body = input.trim()
  if (
    settings.privateMode ||
    /[?？\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(body) ||
    documentCredential(body, settings)
  )
    throw Error()
  const breaks = Array.from(body.matchAll(/[:：]/gu), (m) => m.index).filter(
    (i) => !(/\p{N}$/u.test(body.slice(0, i)) && /^\p{N}/u.test(body.slice(i + 1))),
  )
  if (breaks.length > 1) throw Error()
  const pos = breaks[0]
  const parts = pos === undefined ? [body] : [body.slice(0, pos), body.slice(pos + 1)]
  const pair = parts.length === 1 ? body.split(/\s+is\s+/iu) : parts
  const [title, value, ...extra] = pair.length === 1 ? body.split('は') : pair
  if (
    extra.length ||
    !value ||
    !/[\p{L}\p{N}]/u.test(value) ||
    !title ||
    !/[\p{L}\p{N}]/u.test(title) ||
    documentCredential(title.trim(), settings)
  )
    throw Error()
  return noteFields.parse({ title, body })
}

export async function previewCorrection(db: AppDB, settings: Settings, input: string) {
  const fields = fact(settings, input)
  const { generation, rows } = await noteSnapshot(db)
  const matches = rows.filter((n) => n.kind === 'note' && key(n.title) === key(fields.title))
  const before = matches[0]
  if (matches.length > 1 || (before && (!before.correction || fact(settings, before.body).title !== before.title)))
    throw new Conflict()
  return { ...fields, before, generation }
}
export type Correction = Awaited<ReturnType<typeof previewCorrection>>
const same = (a: Correction, b: Correction) =>
  a.generation === b.generation && a.before?.id === b.before?.id && a.before?.version === b.before?.version
export function watchCorrection(db: AppDB, settings: Settings, plan: Correction, expire: () => void) {
  const sub = liveQuery(() => previewCorrection(db, settings, plan.body)).subscribe({
    next: (current) => {
      if (!same(plan, current)) expire()
    },
    error: expire,
  })
  return () => sub.unsubscribe()
}
export function saveCorrection(db: AppDB, settings: Settings, plan: Correction, active: () => boolean) {
  return db.transaction('rw', db.notes, db.noteEpoch, db.deletion, async () => {
    let current: Correction
    try {
      current = await previewCorrection(db, settings, plan.body)
    } catch (e) {
      if (e instanceof Conflict) return 'changed'
      throw e
    }
    if (!same(plan, current)) return 'changed'
    if (!active()) return 'expired'
    const { title, body, before } = current
    await db.notes.put({
      id: before?.id ?? crypto.randomUUID(),
      kind: 'note',
      title,
      body,
      correction: true,
      updatedAt: Date.now(),
      version: crypto.randomUUID(),
    })
    if (!active()) throw new TaskExpired()
    return 'saved'
  })
}
