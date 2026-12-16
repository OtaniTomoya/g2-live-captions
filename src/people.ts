import { type AppDB, hasVisibleText, type SessionRow } from './db'
import { compareTasks } from './tasks'

export type Member = {
  sessionId: string
  id: string
  name: string
  position: number
  title: string
  mode: string
  at: number
  group: string | null
}
export function directory(rows: readonly SessionRow[]) {
  const groups = new Map<string, Member[]>()
  for (const s of rows) {
    s.participants?.forEach(({ id, name }, i) => {
      const group = s.peopleLinks?.[id] ?? null
      const key = group ?? JSON.stringify([s.id, id])
      let list = groups.get(key)
      if (!list) {
        list = []
        groups.set(key, list)
      }
      list.push({
        sessionId: s.id,
        id,
        name,
        position: i + 1,
        title: s.title ?? '',
        mode: s.modeName,
        at: s.startedAt,
        group,
      })
    })
  }
  return [...groups.values()].map((g) => g.sort((a, b) => b.at - a.at)).sort((a, b) => b[0]!.at - a[0]!.at)
}
export function sameMember(a: Member, b: Member) {
  return a.sessionId === b.sessionId && a.id === b.id
}
export async function readDirectory(db: AppDB) {
  if (await db.deletion.get('all')) throw new Error()
  return directory(await db.sessions.toArray())
}
/** Link one standalone source, or detach one existing member. Compare the complete displayed groups inside the write. */
export function changePerson(db: AppDB, group: Member[], subject: Member, join: boolean, active: () => boolean) {
  return db.transaction('rw', db.sessions, db.deletion, async () => {
    const all = await readDirectory(db)
    const current = all.find((g) => g.some((m) => sameMember(m, subject)))
    if (!active() || !group.length || !current || !all.some((g) => JSON.stringify(g) === JSON.stringify(group)))
      return false
    if (join) {
      if (
        group.some((m) => m.sessionId === subject.sessionId) ||
        current.length !== 1 ||
        JSON.stringify(current[0]) !== JSON.stringify(subject)
      )
        return false
    } else if (group.length < 2 || !group.some((m) => sameMember(m, subject))) return false
    const members = join ? [...group, subject] : group.filter((m) => !sameMember(m, subject))
    const key = crypto.randomUUID()
    for (const m of join ? members : group) {
      const row = await db.sessions.get(m.sessionId)
      if (!row || row.endedAt === null) throw new Error()
      const links = { ...row.peopleLinks }
      if (members.length > 1 && members.includes(m)) links[m.id] = key
      else delete links[m.id]
      await db.sessions.update(row.id, { peopleLinks: links })
    }
    if (!active()) throw new Error()
    return true
  })
}
export async function personDetails(db: AppDB, anchor: Member) {
  return db.transaction('r', [db.sessions, db.deletion, db.segments, db.tasks, db.minutes, db.recaps], async () => {
    const all = await readDirectory(db)
    const group = all.find((g) => g.some((m) => sameMember(m, anchor)))
    if (!group) return null
    const sources = []
    let last: number | null = null
    for (const member of group) {
      const id = member.sessionId
      const session = await db.sessions.get(id)
      if (!session) throw new Error()
      const speech = (
        await db.segments
          .where('sessionId')
          .equals(id)
          .filter((s) => s.participantId === member.id)
          .toArray()
      )
        .map((s) => ({ id: s.id, at: s.at, text: s.editedText ?? s.text }))
        .filter((s) => hasVisibleText(s.text))
        .sort((a, b) => b.at - a.at)
      if (speech.length) last = Math.max(last ?? 0, speech[0]!.at)
      const text = new Map(speech.map((s) => [s.id, s.text]))
      const recap = await db.recaps.get(id)
      const facts =
        recap?.revision === (session.transcriptRevision ?? 0)
          ? recap.points.filter(
              (p) =>
                p.kind !== 'uncertain' &&
                p.kind !== 'action' &&
                p.sources.length > 0 &&
                p.sources.every((q) => text.get(q.id)?.startsWith(q.quote, q.start)),
            )
          : []
      const tasks = (await db.tasks.where('sessionId').equals(id).toArray()).sort(compareTasks)
      const linked = new Set(tasks.map((t) => t.minuteId))
      const minutes = await db.minutes.where('sessionId').equals(id).toArray()
      const open = [
        ...tasks.filter((t) => t.status === 'open').map((t) => t.title),
        ...minutes
          .filter((m) => m.kind === 'todo' && !linked.has(m.id) && (m.status ?? 'open') === 'open')
          .map((m) => m.text),
      ]
      sources.push({ member, speech, facts, open })
    }
    const candidates = all.flatMap((g) =>
      g.length === 1 && !group.some((m) => m.sessionId === g[0]?.sessionId) ? g : [],
    )
    return { group, sources, candidates, last }
  })
}
