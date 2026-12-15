import Dexie, { type EntityTable } from 'dexie'
import type { AppDB, CueRow, MinuteRow, SegmentRow, SessionRow } from './db'

type Source = Pick<
  SessionRow,
  'id' | 'modeId' | 'modeName' | 'title' | 'endedAt' | 'saveIncomplete' | 'endMinutesLimited'
>
export interface Passage {
  source: Source
  at: number
  label: string
  text: string
  kind: 'speech' | 'metadata' | 'summary' | 'minute' | 'hint'
  ids: number[]
  score: number
}

const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/gu, '')
const skip = new Set('の は を で に て た が と いつ です ます か だっ 何 どこ 誰 について 教え ください'.split(' '))
function matcher(query: string) {
  const q = query.normalize('NFKC').toLowerCase().trim()
  const phrase = normalize(q).replace(/[?。!]+$/u, '')
  const terms = new Set<string>()
  if (typeof Intl.Segmenter === 'function') {
    let compound = ''
    for (const part of new Intl.Segmenter('ja', { granularity: 'word' }).segment(q)) {
      if (part.isWordLike && !skip.has(part.segment)) {
        compound += part.segment
        terms.add(part.segment)
      } else {
        if (compound) terms.add(compound)
        compound = ''
      }
    }
    if (compound) terms.add(compound)
  }
  const words = [...terms].filter((t) => t.length > 1 || /\d/u.test(t))
  return (value: string) => {
    const text = normalize(value)
    if (phrase && text.includes(phrase)) return 1
    if (!words.length) return 0
    const matches = words.filter((w) => text.includes(w)).length
    return (matches / words.length) * 0.95
  }
}

const batch = 128
type Entry = SegmentRow | MinuteRow | CueRow
async function* rows<T extends Entry>(table: EntityTable<T, 'id'>, sid: string, signal: AbortSignal) {
  const range = () => table.where('[sessionId+at]').between([sid, Dexie.minKey], [sid, Dexie.maxKey])
  const count = await range().count()
  for (let i = 0; i < count; i += batch) {
    signal.throwIfAborted()
    const page = await range()
      .offset(i)
      .limit(Math.min(batch, count - i))
      .toArray()
    for (const row of page) {
      if (row.id === undefined) throw new Error('missing source')
      yield { ...row, id: row.id }
    }
  }
}
const speaker = { self: '自分', other: '相手', unknown: '話者不明' }
function adjacent(a: SegmentRow, b: SegmentRow, s: SessionRow) {
  return (
    a.speaker === b.speaker &&
    b.at - a.at <= 15000 &&
    !s.saveIncomplete &&
    !s.gaps.some((g) => g.from <= b.at && g.to >= a.at)
  )
}

export async function lookup(db: AppDB, query: string, signal: AbortSignal) {
  const hits: Passage[] = []
  const trimmed = query.trim()
  if (!trimmed || Array.from(trimmed).length > 500) throw new RangeError()
  const score = matcher(trimmed)
  const check = async () => {
    signal.throwIfAborted()
    if (await db.deletion.get('all')) throw new Error('deleting')
  }
  await check()
  const last = await db.sessions.orderBy(':id').last()
  let cursor: string | undefined
  while (last && cursor !== last.id) {
    await check()
    const page: SessionRow[] = await db.sessions
      .where(':id')
      .between(cursor ?? '', last.id, cursor === undefined, true)
      .limit(32)
      .toArray()
    if (!page.length) break
    for (const s of page) {
      signal.throwIfAborted()
      cursor = s.id
      const { id, modeId, modeName, title, endedAt, saveIncomplete, endMinutesLimited } = s
      const source: Source = {
        id,
        modeId,
        modeName,
        endedAt,
        ...(title ? { title } : {}),
        ...(saveIncomplete ? { saveIncomplete } : {}),
        ...(endMinutesLimited ? { endMinutesLimited } : {}),
      }
      function add(kind: Passage['kind'], label: string, at: number, text: string, ids: number[], rank = score(text)) {
        if (!rank) return
        hits.push({ source, kind, label, at, text, ids, score: rank })
        hits.sort(
          (a, b) => b.score - a.score || Number(b.kind === 'speech') - Number(a.kind === 'speech') || b.at - a.at,
        )
        if (hits.length > 50) hits.pop()
      }
      add(
        'metadata',
        '会話名・モード名',
        s.startedAt,
        [title, modeName].filter(Boolean).join(' ・ '),
        [],
        Math.max(score(title ?? ''), score(modeName)),
      )
      add('summary', 'AIの要約', s.startedAt, s.state.summary, [])
      let previous: (SegmentRow & { id: number }) | undefined
      let previousRank = 0
      for await (const row of rows(db.segments, id, signal)) {
        const rank = score(row.text)
        if (previous) {
          const pair = previous.text + '\n' + row.text
          const combined = adjacent(previous, row, s) ? score(pair) : 0
          if (combined && combined >= Math.max(previousRank, rank) && (!rank || combined > rank)) {
            add('speech', speaker[row.speaker], previous.at, pair, [previous.id, row.id], combined)
          } else add('speech', speaker[previous.speaker], previous.at, previous.text, [previous.id], previousRank)
        }
        previous = row
        previousRank = rank
      }
      if (previous) add('speech', speaker[previous.speaker], previous.at, previous.text, [previous.id], previousRank)
      for await (const m of rows(db.minutes, id, signal))
        add('minute', 'AIの議事録', m.at, [m.text, m.answer].filter(Boolean).join('\n'), [m.id])
      for await (const c of rows(db.cues, id, signal))
        add(
          'hint',
          'AI生成 ・ ' + c.label,
          c.at,
          [c.trigger, c.text].filter(Boolean).join('\n'),
          [c.id],
          Math.max(score(c.label), score(c.trigger), score(c.text)),
        )
    }
  }
  await check()
  return hits
}

// Stored transcript, cue and minute rows are append-only until their session is deleted.
// Watch just returned sessions, not another scan on every live checkpoint.
export async function currentSources(db: AppDB, hits: Passage[]) {
  if (await db.deletion.get('all')) return false
  const ids = [...new Set(hits.map((h) => h.source.id))]
  const sessions = await db.sessions.bulkGet(ids)
  return hits.every((h) => {
    const s = sessions[ids.indexOf(h.source.id)]
    return (
      s &&
      s.title === h.source.title &&
      s.endedAt === h.source.endedAt &&
      !!s.saveIncomplete === !!h.source.saveIncomplete &&
      !!s.endMinutesLimited === !!h.source.endMinutesLimited &&
      (h.kind !== 'summary' || s.state.summary === h.text)
    )
  })
}
