import { containsCredential, type Settings } from './config'
import type { AppDB } from './db'
import { currentSources, excerpt, lookup, type Passage } from './history'
import { matcher, normalizeHistory } from './history-terms'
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
  const best: RecordHit[] = []
  let omitted = false
  function add(hit: RecordHit) {
    if (!hit.rank) return
    const reply = hit.passage?.following
    const texts = reply ? [hit.text, reply.text] : [hit.text]
    if (
      texts.some((t) => containsCredential(t, settings)) ||
      Array.from(texts.join('')).length > 1200 ||
      containsCredential(texts.join('').replace(/\s*[\r\n\u2028\u2029]\s*/gu, ''), settings)
    ) {
      omitted = true
      return
    }
    if (
      hit.passage?.kind === 'speech' &&
      best.some(
        (h) =>
          h.passage?.kind === 'speech' &&
          h.passage.source.id === hit.passage?.source.id &&
          h.passage.ids.some((id) => hit.passage?.ids.includes(id) || id === hit.passage?.beforeId) &&
          h.text === hit.text &&
          h.kind === hit.kind,
      )
    )
      return
    best.push(hit)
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
      const rank = score(row.body)
      if (rank)
        add({
          rank: rank + 1,
          kind: notes[row.kind],
          text: row.body,
          at: row.updatedAt,
          label: row.title,
          note: { id: row.id, version: row.version },
        })
    }
  }
  signal.throwIfAborted()
  // A reply can also rank independently. Charge the same source turn only once.
  const hits: RecordHit[] = []
  const parents = new Map<RecordHit, RecordHit>()
  const existing = (h: RecordHit) =>
    h.passage?.kind === 'speech'
      ? hits.find(
          (other) =>
            other.passage?.kind === 'speech' &&
            other.passage.source.id === h.passage?.source.id &&
            other.at === h.at &&
            other.text === h.text,
        )
      : undefined
  let room = 1200
  for (const h of best) {
    const p = h.passage
    const f = p?.following
    const pair: RecordHit[] = [h]
    if (p && f)
      pair.push({
        kind: roleLabel(f.role),
        at: f.at,
        text: f.text,
        rank: h.rank,
        label: (p.source.title || p.source.modeName) + '　' + f.label,
        passage: p,
      })
    const fresh = pair.filter((item) => !existing(item))
    const n = fresh.reduce((sum, item) => sum + Array.from(item.text).length, 0)
    if (hits.length + fresh.length > 3 || n > room) {
      omitted = true
      continue
    }
    room -= n
    hits.push(...fresh)
    if (pair[1]) parents.set(existing(pair[1])!, existing(h)!)
  }
  hits.sort((a, b) => a.at - b.at)
  for (const [child, parent] of parents) child.replyTo = hits.indexOf(parent)
  if (!hits.length) return { omitted }
  if (
    containsCredential(
      hits
        .map((h) => h.text)
        .join('')
        .replace(/\s*[\r\n\u2028\u2029]\s*/gu, ''),
      settings,
    )
  )
    return { omitted: true }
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
