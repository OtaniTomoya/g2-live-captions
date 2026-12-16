import { type AppDB, hasVisibleText, type SessionRow } from './db'
import { compareTasks, TaskExpired } from './tasks'
import { markedMinutes } from './ui/format'

export type Member = {
  sessionId: string
  id: string
  name: string
  revision: number
  sequence: number
  position: number
  title: string
  mode: string
  at: number
  group: string | null
}
export function directory(rows: readonly SessionRow[]) {
  const groups = new Map<string, Member[]>()
  const sequence = new Map<number, number>()
  for (const s of rows) {
    const minute = Math.floor(s.startedAt / 60000)
    const n = 1 + (sequence.get(minute) ?? 0)
    sequence.set(minute, n)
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
        title: s.title ?? (!s.hideAutoTitle && s.post?.title ? 'AI案　' + s.post.title : ''),
        revision: s.transcriptRevision ?? 0,
        sequence: n,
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
  return directory(await db.sessions.orderBy('endedAt').toArray())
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
export async function personDetails(db: AppDB, anchor: Member, limits: ReadonlyMap<string, number> = new Map()) {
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
      const limit = limits.get(id) ?? 3
      const speech = (
        await db.segments
          .where('[sessionId+at]')
          .between([id, -Infinity], [id, Infinity])
          .reverse()
          .filter((s) => s.participantId === member.id && hasVisibleText(s.editedText ?? s.text))
          .limit(limit + 1)
          .toArray()
      ).map((s) => ({ id: s.id, at: s.at, text: s.editedText ?? s.text }))
      const more = speech.length > limit
      if (more) speech.pop()
      if (speech.length) last = Math.max(last ?? 0, speech[0]!.at)
      const recap = await db.recaps.get(id)
      const keys = [...new Set(recap?.points.flatMap((p) => p.sources.map((q) => q.id)) ?? [])]
      const text = new Map<number, string>()
      if (keys.length)
        for (const row of await db.segments.bulkGet(keys)) {
          if (row?.sessionId === id && row.id && row.participantId === member.id)
            text.set(row.id, row.editedText ?? row.text)
        }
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
      const minutes = markedMinutes(session, await db.minutes.where('sessionId').equals(id).toArray())
      const open = [
        ...tasks.filter((t) => t.status === 'open').map((t) => t.title),
        ...minutes
          .filter((m) => m.kind === 'todo' && !linked.has(m.id) && (m.status ?? 'open') === 'open')
          .map((m) => m.text),
      ]
      sources.push({ member, speech, more, facts, open })
    }
    const candidates = all.flatMap((g) =>
      g.length === 1 && !group.some((m) => m.sessionId === g[0]?.sessionId) ? g : [],
    )
    return { group, sources, candidates, last }
  })
}

export const memoryKey = (s: string) => s.normalize('NFKC').toLowerCase().replaceAll('ς', 'σ').trim()

export function duplicateNames<T extends { name: string }>(groups: T[][]) {
  const key = (name: string) => memoryKey(name).replace(/\s+/gu, '')
  const counts = new Map<string, number>()
  for (const group of groups) {
    for (const name of new Set(group.map((m) => key(m.name)))) counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return groups.flatMap((group) => {
    const names = [...new Set(group.map((m) => m.name).filter((name) => counts.get(key(name))! > 1))]
    return names.length ? [{ group, names }] : []
  })
}

export function readMemory(db: AppDB) {
  return db.transaction(
    'r',
    [db.sessions, db.cards, db.tasks, db.places, db.deletion, db.segments, db.cues],
    async () => {
      if (await db.deletion.get('all')) throw new Error()
      const rows = await db.sessions.orderBy('endedAt').toArray()
      const sources = new Map(rows.map((s) => [s.id, s]))
      const tasks = (await db.tasks.toArray())
        .filter((t) => t.status === 'open' || t.status === 'done')
        .sort(compareTasks)
      const places = (await db.places.toArray())
        .flatMap((p) => {
          const s = sources.get(p.sessionId)
          if (!s || p.kind === 'unavailable') return []
          return [
            {
              id: s.id,
              at: s.startedAt,
              mode: s.modeName,
              title: s.title ?? (!s.hideAutoTitle && s.post?.title ? 'AI案　' + s.post.title : ''),
              name:
                p.kind === 'label'
                  ? p.label
                  : `おおよその緯度 ${p.latitude.toFixed(1)}°、経度 ${p.longitude.toFixed(1)}°`,
            },
          ]
        })
        .sort((a, b) => b.at - a.at)
      const marked = rows.flatMap((session) =>
        kinds.flatMap((kind) => [...new Set(session.marks?.[kind])].map((id) => ({ session, id, kind }))),
      )
      const ids = [...new Set(marked.map((m) => m.id))]
      const speech = new Map<number, import('./db').SegmentRow>()
      for (let i = 0; i < ids.length; i += 200) {
        for (const row of await db.segments.bulkGet(ids.slice(i, i + 200))) if (row?.id) speech.set(row.id, row)
      }
      const marks = marked
        .flatMap(({ session, id, kind }) => {
          const row = speech.get(id)
          if (!row || row.sessionId !== session.id || !hasVisibleText(row.editedText ?? row.text)) return []
          return [{ session, row, kind, id }]
        })
        .sort((a, b) => b.row.at - a.row.at || b.id - a.id)
      const cueMarks = new Map(rows.filter((s) => s.marks?.cue?.length).map((s) => [s.id, new Set(s.marks?.cue)]))
      const cueIds = [...new Set(rows.flatMap((s) => s.marks?.cue ?? []))]
      const keptCues = []
      for (let i = 0; i < cueIds.length; i += 200) {
        for (const cue of await db.cues.bulkGet(cueIds.slice(i, i + 200))) {
          if (!cue?.id || !hasVisibleText(cue.text)) continue
          const session = sources.get(cue.sessionId)
          if (session && cueMarks.get(session.id)?.has(cue.id)) keptCues.push({ session, cue, id: cue.id })
        }
      }
      return {
        cards: (await db.cards.toArray()).sort((a, b) => b.updatedAt - a.updatedAt),
        keptCues,
        marks,
        groups: directory(rows),
        tasks,
        places,
        ids: new Set(sources.keys()),
      }
    },
  )
}

export const kinds = ['出来事', 'アイデア', 'ブックマーク'] as const
export type MarkKind = (typeof kinds)[number]
export function toggleMark(db: AppDB, source: SessionRow, id: number, kind: MarkKind | 'cue', active: () => boolean) {
  return db.transaction('rw', db.sessions, kind === 'cue' ? db.cues : db.segments, db.deletion, async () => {
    const current = await db.sessions.get(source.id)
    const row = kind === 'cue' ? await db.cues.get(id) : await db.segments.get(id)
    const marked = !!source.marks?.[kind]?.includes(id)
    if (
      !current ||
      current.endedAt == null ||
      source.endedAt == null ||
      !row ||
      row.sessionId !== source.id ||
      !hasVisibleText(('editedText' in row ? row.editedText : undefined) ?? row.text) ||
      (current.transcriptRevision ?? 0) !== (source.transcriptRevision ?? 0) ||
      !!current.marks?.[kind]?.includes(id) !== marked ||
      (await db.deletion.get('all'))
    )
      return 'changed' as const
    if (!active()) return 'expired' as const
    const ids = new Set(current.marks?.[kind])
    if (marked) ids.delete(id)
    else ids.add(id)
    await db.sessions.update(source.id, { marks: { ...current.marks, [kind]: [...ids] } })
    if (!active()) throw new TaskExpired()
    return 'saved' as const
  })
}
