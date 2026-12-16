import { containsCredential, type Settings } from './config'
import type { AppDB } from './db'
import { currentSources, excerpt, lookup, type Passage } from './history'
import { matcher, normalizeHistory } from './history-terms'
import { correctionQuestion } from './memory-correction'
import type { Note } from './notes'
import { sameAction } from './recap-store'

type RecordHit = {
  text: string
  at: number
  kind: string
  label: string
  rank: number
  replyTo?: number
  passage?: Passage
  note?: Pick<Note, 'id' | 'version'>
}
const roleLabel = (role: Passage['role']) =>
  '過去の発言・' + (role === 'self' ? '自分' : role === 'other' ? '相手' : '話者不明')
const generated = { summary: 'AI要約', recap: '保存したAI要約', minute: 'AI議事録', hint: 'AIヒント' }
const notes = { self: '自己紹介', topic: 'プロフィール', note: 'ノート' }
const ids = (text: string) => normalizeHistory(text).match(/[a-z0-9]+(?:[-_][a-z0-9]+)*/gu) ?? []
function relevant(question: string) {
  const score = matcher(question)
  const codes = ids(question).filter((s) => /[a-z]/.test(s) && /\d/.test(s))
  const subject = /^([\p{sc=Han}\p{sc=Katakana}ー々]{2,32})の/u.exec(normalizeHistory(question))?.[1]
  const anchor =
    subject &&
    ![
      '今回',
      '前回',
      '過去',
      '以前',
      '自分',
      '相手',
      '私達',
      '最後',
      '最近',
      '今日',
      '明日',
      '昨日',
      '来週',
      '先週',
    ].includes(subject)
      ? new RegExp('(?:^|[^\\p{sc=Han}\\p{sc=Katakana}ー々])' + subject + '(?![\\p{sc=Han}\\p{sc=Katakana}ー々])', 'u')
      : null
  return (text: string) => {
    if (codes.length) {
      const actual = new Set(ids(text))
      if (!codes.every((id) => actual.has(id))) return 0
    }
    if (anchor && !anchor.test(normalizeHistory(text))) return 0
    const rank = score(text)
    return rank >= 0.95 || anchor || codes.length ? rank : 0
  }
}

export async function liveMemory(
  db: AppDB,
  exclude: string,
  question: string,
  settings: Settings,
  signal: AbortSignal,
) {
  const score = relevant(question)
  const best: { turns: RecordHit[]; rank: number; at: number; nextId: number | undefined }[] = []
  // Only checked on candidates within the 1,200-code-point budget. Joining
  // lines can erase the word boundary immediately before a credential.
  function unsafe(turns: RecordHit[]) {
    const raw = turns.map((t) => t.text).join('\n')
    if (containsCredential(raw, settings)) return true
    const lines = raw.split(/[\r\n\u2028\u2029]/u)
    let suffix = ''
    for (const line of lines.reverse()) {
      if (!line.trim()) continue
      suffix = line.trim() + suffix
      if (containsCredential(suffix, settings)) return true
    }
    return false
  }
  let omitted = false
  function add(hit: RecordHit) {
    if (!hit.rank) return
    const p = hit.passage
    const f = p?.following
    const turns: RecordHit[] = [hit]
    let rank = hit.rank
    if (p?.kind === 'speech') {
      // lookup emits in source order. Extend the earlier exchange before testing
      // limits so dropping a correction cannot leave its parent in a prior pair.
      for (const group of best) {
        if (group.nextId === undefined || (!p.ids.includes(group.nextId) && p.beforeId !== group.nextId)) continue
        best.splice(best.indexOf(group), 1)
        turns.unshift(...group.turns.slice(0, -1))
        rank = Math.max(rank, group.rank)
        break
      }
      if (f)
        turns.push({
          kind: roleLabel(f.role),
          at: f.at,
          text: f.text,
          rank,
          label: (p.source.title || p.source.modeName) + '　' + f.label,
          passage: p,
        })
      if (
        best.some(
          (group) =>
            group.nextId === f?.speechId &&
            group.turns.some(
              (h) =>
                h.passage?.kind === 'speech' &&
                h.passage.source.id === p.source.id &&
                h.passage.ids.some((id) => p.ids.includes(id) || p.beforeId === id) &&
                h.text === hit.text &&
                h.kind === hit.kind,
            ),
        )
      )
        return
    }
    const text = turns.map((t) => t.text).join('')
    if (turns.length > 3 || Array.from(text).length > 1200 || unsafe(turns)) {
      omitted = true
      return
    }
    best.push({ turns, rank, at: hit.at, nextId: f?.speechId })
    best.sort((a, b) => b.rank - a.rank || b.at - a.at)
    if (best.length > 3) {
      best.pop()
      omitted = true
    }
  }
  function consider(p: Passage) {
    if (p.inferred || p.kind === 'metadata') return
    const speech = p.kind === 'speech'
    const task = p.kind === 'task'
    if (task && p.label.includes('対象外')) return
    if (!speech && !task && p.label.includes('編集前')) return
    const text = speech ? excerpt(p) : p.text
    const rank = score(text)
    if (!rank) return
    const kind = speech
      ? roleLabel(p.role)
      : task
        ? 'やること・' + p.label
        : p.kind === 'minute'
          ? p.label
          : generated[p.kind as keyof typeof generated]
    add({
      rank: rank + (speech || task ? 1 : 0),
      kind,
      text,
      at: p.at,
      label: task ? 'やること' : (p.source.title || p.source.modeName) + '　' + p.label,
      passage: p,
    })
  }
  await lookup(db, question, signal, undefined, { exclude, consider })
  let cursor: string | undefined
  const match = correctionQuestion(question)
  let priority = 0
  let correction: RecordHit | undefined
  const last = await db.notes.orderBy(':id').last()
  while (last && cursor !== last.id) {
    signal.throwIfAborted()
    const batch: Note[] = await db.notes
      .where(':id')
      .between(cursor ?? '', last.id, !cursor, true)
      .limit(64)
      .toArray()
    if (!batch.length) break
    for (const row of batch) {
      cursor = row.id
      const level = match(row)
      const rank = row.correction ? Number(level > priority) : score(row.body)
      if (rank) {
        const hit: RecordHit = {
          rank: rank + 1,
          kind: notes[row.kind],
          text: row.body,
          at: row.updatedAt,
          label: row.title,
          note: { id: row.id, version: row.version },
        }
        if (level) {
          priority = level
          correction = hit
        } else add(hit)
      }
    }
  }
  if (correction) add(correction)
  signal.throwIfAborted()
  let room = 1200
  const hits: RecordHit[] = []
  const parents = new Map<RecordHit, RecordHit>()
  for (const { turns } of best) {
    const n = turns.reduce((sum, t) => sum + Array.from(t.text).length, 0)
    if (hits.length + turns.length > 3 || n > room) {
      omitted = true
      continue
    }
    room -= n
    hits.push(...turns)
    for (let i = 1; i < turns.length; i++) parents.set(turns[i]!, turns[i - 1]!)
  }
  hits.sort((a, b) => a.at - b.at)
  for (const [child, parent] of parents) child.replyTo = hits.indexOf(parent)
  if (!hits.length) return { omitted }
  if (unsafe(hits)) return { omitted: true }
  const passages = [...new Set(hits.flatMap((h) => (h.passage ? [h.passage] : [])))]
  const refs = hits.flatMap((h) => (h.note ? [h.note] : []))
  const minutes = passages.filter((p) => p.kind === 'minute')
  const valid = () =>
    db.transaction('r', [db.deletion, db.sessions, db.notes, db.recaps, db.tasks, db.minutes], async () => {
      for (const p of passages) {
        if (p.kind !== 'recap') continue
        const recap = await db.recaps.get(p.source.id)
        const point = recap?.points[p.ids[0]!]
        if (!recap || !point) return false
        if (
          point.kind === 'action' &&
          (await db.minutes
            .where('sessionId')
            .equals(p.source.id)
            .filter((m) => sameAction(m, recap, point))
            .first())
        )
          return false
      }
      const current = await db.minutes.bulkGet(minutes.map((p) => p.ids[0]!))
      if (!current.every((row, i) => row && (row.revision ?? 0) === minutes[i]?.minuteRevision)) return false
      const rows = await db.notes.bulkGet(refs.map((r) => r.id))
      return (
        refs.every((r, i) => rows[i]?.version === r.version) &&
        (await currentSources(db, passages))?.length === passages.length
      )
    })
  return {
    omitted:
      omitted ||
      passages.some(
        (p) =>
          (p.kind !== 'task' && p.source.endedAt === null) ||
          !!p.gaps ||
          !!p.source.saveIncomplete ||
          !!p.source.endMinutesLimited,
      ),
    memory: { hits, valid },
  }
}
export type LiveMemory = NonNullable<Awaited<ReturnType<typeof liveMemory>>['memory']>
