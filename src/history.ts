import Dexie, { type EntityTable } from 'dexie'
import { RECAP_MARK } from './cues/prompts'
import type { AppDB, CueRow, MinuteRow, SegmentRow, SessionRow } from './db'
import { participantLabel } from './db'
import { type HistoryTerms, historyMatcher, matcher } from './history-terms'
import { sameAction } from './recap-store'
import { reconcile } from './retention'
import { statusText, type TaskRow } from './tasks'

type Source = Pick<
  SessionRow,
  'transcriptRevision' | 'id' | 'modeId' | 'modeName' | 'title' | 'endedAt' | 'saveIncomplete' | 'endMinutesLimited'
>
export interface Passage {
  source: Source
  gaps: string
  at: number
  label: string
  text: string
  generation?: string
  minuteRevision?: number
  taskRevision?: number
  kind: 'recap' | 'task' | 'speech' | 'metadata' | 'summary' | 'minute' | 'hint'
  ids: number[]
  inferred: boolean
  score: number
  beforeId?: number
  before?: string
  after?: string
  role?: SegmentRow['speaker']
  following?: Pick<Passage, 'text' | 'at' | 'label' | 'role'> & { speechId?: number }
}

const summaryParts = (s: SessionRow) => s.state.summary.split(`\n${RECAP_MARK}\n`)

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
function nearby(a: SegmentRow, b: SegmentRow, s: SessionRow) {
  return (
    b.at >= a.at &&
    b.at - a.at <= 15000 &&
    !s.saveIncomplete &&
    (s.gaps.length < 100 || a.at > (s.gaps[0]?.to ?? Infinity)) &&
    !s.gaps.some((g) => g.from <= b.at && g.to >= a.at)
  )
}

export const excerpt = (h: Passage) => [h.before, h.text, h.after].filter(Boolean).join('\n')
export const eligibleSpeech = (h: Passage) =>
  h.kind === 'speech' && !h.inferred && h.score >= 0.95 && !h.source.saveIncomplete
export class RetentionCheckFailed extends Error {}
export async function lookup(
  db: AppDB,
  query: string,
  signal: AbortSignal,
  terms?: HistoryTerms,
  live?: { exclude: string; consider: (hit: Passage) => void },
) {
  const hits: Passage[] = []
  const candidates: Passage[] = []
  let incomplete = false
  const trimmed = query.trim()
  if (!trimmed || Array.from(trimmed).length > 500) throw new RangeError()
  const ordinary = matcher(trimmed)
  const matches = terms && historyMatcher(trimmed, terms)
  const score = (text: string, speech = false) => {
    if (!matches || !speech) return ordinary(text, speech)
    const direct = ordinary(text)
    return matches(text, undefined, direct >= 0.95) ? 1 : Math.min(0.9, direct)
  }
  const check = async () => {
    signal.throwIfAborted()
    if (await db.deletion.get('all')) throw new Error('deleting')
    signal.throwIfAborted()
  }
  await check()
  await reconcile(db).catch(async () => {
    await check()
    throw new RetentionCheckFailed()
  })
  await check()
  function rankHit(hit: Passage) {
    if (live) {
      if (hit.kind !== 'speech') live.consider(hit)
      return
    }
    hits.push(hit)
    hits.sort(
      (a, b) =>
        Number(a.inferred) - Number(b.inferred) ||
        b.score - a.score ||
        Number(b.kind === 'speech') - Number(a.kind === 'speech') ||
        b.at - a.at,
    )
    if (hits.length > 50) hits.pop()
  }
  const term = trimmed.normalize('NFKC')
  const monthDay = /^(\d{1,2})(?:月(\d{1,2})日?|\/(\d{1,2}))$/u.exec(term)
  const iso = /^\d{4}-\d{2}-\d{2}$/u.test(term)
  const state = ['完了', '完了済み', '未完了', '対象外'].includes(term)
  function matchMetadata(task: TaskRow, label: string) {
    if (state)
      return Number(
        term === '対象外' ? task.status.startsWith('dismissed') : task.status === (term === '未完了' ? 'open' : 'done'),
      )
    if (iso) return Number(task.due === term)
    if (monthDay)
      return Number(
        !!task.due &&
          Number(task.due.slice(5, 7)) === Number(monthDay[1]) &&
          Number(task.due.slice(8)) === Number(monthDay[2] ?? monthDay[3]),
      )
    return score(label)
  }
  let taskCursor: string | undefined
  const lastTask = await db.tasks.orderBy(':id').last()
  while (lastTask && taskCursor !== lastTask.id) {
    await check()
    const batch: TaskRow[] = await db.tasks
      .where(':id')
      .between(taskCursor ?? '', lastTask.id, taskCursor === undefined, true)
      .limit(64)
      .toArray()
    if (!batch.length) break
    for (const task of batch) {
      taskCursor = task.id
      if (live && task.sessionId === live.exclude) continue
      const label = [task.category, statusText[task.status], task.urgent ? '急ぎ' : '', task.due]
        .filter(Boolean)
        .join(' ・ ')
      const rank = Math.max(score(task.title), matchMetadata(task, label))
      if (rank)
        rankHit({
          kind: 'task',
          taskRevision: task.revision,
          source: { id: task.id, modeId: '', modeName: 'やること', endedAt: null },
          at: task.createdAt,
          text: task.title,
          label,
          ids: [],
          score: rank,
          inferred: false,
          gaps: '',
        })
    }
  }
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
    const recaps = await db.recaps.bulkGet(page.map((s) => s.id))
    for (const [pageIndex, s] of page.entries()) {
      signal.throwIfAborted()
      cursor = s.id
      if (s.id === live?.exclude) continue
      if (s.gaps.length || s.saveIncomplete || s.endMinutesLimited) incomplete = true
      const { id, modeId, modeName, title, endedAt, saveIncomplete, endMinutesLimited } = s
      const labelOf = (row: SegmentRow) => participantLabel(s.participants, row.participantId) ?? speaker[row.speaker]
      const source: Source = {
        ...(s.transcriptRevision ? { transcriptRevision: s.transcriptRevision } : {}),
        id,
        modeId,
        modeName,
        endedAt,
        ...(title ? { title } : {}),
        ...(saveIncomplete ? { saveIncomplete } : {}),
        ...(endMinutesLimited ? { endMinutesLimited } : {}),
      }
      const gapKey = s.gaps.length ? JSON.stringify(s.gaps) : ''
      function add(
        kind: Passage['kind'],
        label: string,
        at: number,
        text: string,
        ids: number[],
        rank = score(text),
        context: Pick<
          Passage,
          'minuteRevision' | 'generation' | 'beforeId' | 'before' | 'after' | 'following' | 'role'
        > = {},
        revision = 0,
      ) {
        if (!rank) return
        if (
          s.transcriptRevision &&
          s.transcriptRevision !== revision &&
          kind !== 'recap' &&
          kind !== 'speech' &&
          kind !== 'metadata'
        )
          label += '（編集前）'
        const inferred = kind === 'speech' && !matches && !score(text)
        const hit = { inferred, gaps: gapKey, source, kind, label, at, text, ids, score: rank, ...context }
        if (!matches || kind !== 'speech') rankHit(hit)
        return hit
      }
      add(
        'metadata',
        '会話名・モード名',
        s.startedAt,
        [title, modeName].filter(Boolean).join(' ・ '),
        [],
        Math.max(score(title ?? ''), score(modeName)),
      )
      for (const p of s.participants ?? [])
        add('metadata', '参加者', s.startedAt, participantLabel(s.participants, p.id)!, [], score(p.name))
      for (const [i, text] of summaryParts(s).entries())
        add('summary', 'AIの要約（会話開始日時）', s.startedAt, text, [i])
      const recap = recaps[pageIndex]
      const accepted = new Set<number>()
      function addRecap() {
        if (recap && recap.revision === (s.transcriptRevision ?? 0))
          for (const [i, point] of recap.points.entries())
            if (!accepted.has(i))
              add('recap', '保存したAI要約', recap.at, point.text, [i], score(point.text), {
                generation: recap.generation,
              })
      }
      if (!live) addRecap()
      type Final = SegmentRow & { id: number }
      let before: Final | undefined
      let previous: Final | undefined
      let covered: Passage | undefined
      let withAfter: Passage | undefined
      // Finish context before counting sources, independently of the 50 visible hits.
      let lastAfterId: number | undefined
      function collect(hit: Passage, afterId?: number) {
        if (live) {
          live.consider(hit)
          return
        }
        if (matches?.(excerpt(hit), hit.following?.text)) hit.score = 1
        if (matches) rankHit(hit)
        if (candidates.length >= 4 || !eligibleSpeech(hit)) return
        const last = candidates.at(-1)
        // Overlapping pairs may cover the very same rows once context is attached.
        if (
          matches &&
          last?.source === source &&
          (last.beforeId ?? last.ids[0]) === (hit.beforeId ?? hit.ids[0]) &&
          (lastAfterId ?? last.ids.at(-1)) === (afterId ?? hit.ids.at(-1))
        )
          return
        if (
          last &&
          last.source === source &&
          hit.beforeId !== undefined &&
          (hit.beforeId === last.ids.at(-1) || hit.beforeId === lastAfterId) &&
          Array.from(last.text).length <= 1200
        ) {
          // Adjacent hits share two finals. With one intervening final, retain it once.
          const bridge = hit.beforeId === lastAfterId ? [hit.beforeId] : []
          const text = bridge.length ? [last.text, hit.before, hit.text] : [last.text, hit.text]
          const merged = { ...last, ids: [...last.ids, ...bridge, ...hit.ids], text: text.join('\n') }
          delete merged.after
          if (hit.after !== undefined) merged.after = hit.after
          if (hit.following) merged.following = hit.following
          candidates[candidates.length - 1] = merged
        } else candidates.push(hit)
        lastAfterId = afterId
      }
      const roleOf = (row: Final) => (row.participantId ? ('unknown' as const) : row.speaker)
      function emit(row: Final, next?: Final, separate?: Final) {
        const following = separate && {
          ...(live ? { speechId: separate.id } : {}),
          text: separate.text,
          at: separate.at,
          label: labelOf(separate),
          ...(matches || live ? { role: roleOf(separate) } : {}),
        }
        if (withAfter) {
          if (following) withAfter.following = following
          collect(withAfter, row.id)
        }
        withAfter = undefined
        if (covered && following) covered.following = following
        const request = before ? before.text + '\n' + row.text : row.text
        const rank = following && matches?.(request, following.text) ? 1 : score(row.text, true)
        const pair = next ? `${row.text}\n${next.text}` : ''
        const combined = next ? score(pair, true) : 0
        // A reply can be the only matching expression. Keep the first two request
        // lines together even if all anchors already occur in the first line.
        const pendingReply =
          matches &&
          !covered &&
          next &&
          rank > 0 &&
          rank < 0.95 &&
          combined === rank &&
          score(next.text, true) < rank &&
          matches(row.text, undefined, true)
        if (
          next &&
          combined &&
          (!matches && score(pair)
            ? combined > score(row.text) && combined > score(next.text)
            : pendingReply || (combined > rank && combined > score(next.text, true)))
        ) {
          // The second pair begins on the last final of the first one.
          if (
            covered &&
            eligibleSpeech(covered) &&
            combined >= 0.95 &&
            (matches || score(pair)) &&
            Array.from(covered.text).length <= 1200
          ) {
            covered.ids.push(next.id)
            covered.text += '\n' + next.text
            return
          }
          if (covered) {
            covered.after = next.text
            withAfter = covered
          }
          covered = add('speech', labelOf(row), row.at, pair, [row.id, next.id], combined, {
            ...(matches || live ? { role: roleOf(row) } : {}),
            ...(before ? { beforeId: before.id, before: before.text } : {}),
          })
          return
        }
        if (covered && next) {
          covered.after = next.text
          withAfter = covered
        }
        if (covered && !next) collect(covered)
        // A neutral middle final may be the only one whose retained context
        // contains both halves of the match. Both links already passed nearby.
        const bridge =
          matches &&
          !covered &&
          !rank &&
          before &&
          next &&
          combined < 0.95 &&
          matches(request + '\n' + next.text) &&
          score(request, true) < 0.95
        if ((rank || bridge) && !covered) {
          const hit = add('speech', labelOf(row), row.at, row.text, [row.id], bridge ? 1 : rank, {
            ...(matches || live ? { role: roleOf(row) } : {}),
            ...(before ? { beforeId: before.id, before: before.text } : {}),
            ...(next ? { after: next.text } : {}),
            ...(following ? { following } : {}),
          })
          if (next) withAfter = hit
          else if (hit) collect(hit)
        }
        covered = undefined
      }
      // Live evidence uses one turn for an entire nearby reply. Delay emitting
      // its parent until the reply closes, including across Dexie batch boundaries.
      let parent: Final | undefined
      let last: Final | undefined
      for await (const stored of rows(db.segments, id, signal)) {
        const row = { ...stored, text: stored.editedText ?? stored.text }
        const close = previous && nearby(last ?? previous, row, s)
        const linked =
          previous &&
          close &&
          (previous.participantId
            ? previous.participantId === row.participantId
            : !row.participantId && previous.speaker !== 'unknown' && previous.speaker === row.speaker)
        if (live) {
          last = row
          if (previous && linked && row.at - previous.at <= 15000) {
            // 2,401 UTF-16 units cannot fit 1,200 code points. Keep an
            // over-budget value for rejection and stop buffering this turn.
            if (previous.text.length <= 2400) previous = { ...previous, text: previous.text + '\n' + row.text }
            continue
          }
          if (parent) emit(parent, undefined, previous)
          parent = undefined
          if (previous) {
            if (close && !linked) parent = previous
            else emit(previous)
          }
          previous = row
          continue
        }
        if (previous) emit(previous, linked ? row : undefined, close && !linked ? row : undefined)
        before = linked ? previous : undefined
        previous = row
      }
      if (parent) emit(parent, undefined, previous)
      if (previous) emit(previous)
      for await (const m of rows(db.minutes, id, signal)) {
        if (live && m.accepted && recap)
          for (const [i, point] of recap.points.entries()) {
            if (point.kind === 'action' && sameAction(m, recap, point)) accepted.add(i)
          }
        const todo = live && m.kind === 'todo'
        if (todo && (m.status?.startsWith('dismissed') || (await db.tasks.where('minuteId').equals(m.id).count())))
          continue
        add(
          'minute',
          todo ? 'AIの議事録・' + statusText[m.status ?? 'open'] : 'AIの議事録',
          m.at,
          [m.text, m.answer].filter(Boolean).join('\n'),
          [m.id],
          undefined,
          live ? { minuteRevision: m.revision ?? 0 } : {},
          m.accepted?.revision,
        )
      }
      if (live) addRecap()
      for await (const c of rows(db.cues, id, signal))
        add(
          'hint',
          `AI生成 ・ ${c.label}`,
          c.at,
          [c.trigger, c.text].filter(Boolean).join('\n'),
          [c.id],
          Math.max(score(c.label), score(c.trigger), score(c.text)),
        )
    }
  }
  await check()
  return { hits, incomplete, candidates }
}

// Transcript edits increment the session revision atomically.
// Watch just returned sessions, not another scan on every live checkpoint.
export async function currentSources(db: AppDB, hits: Passage[]) {
  if (await db.deletion.get('all')) return null
  const recapIds = [...new Set(hits.filter((h) => h.kind === 'recap').map((h) => h.source.id))]
  const recaps = recapIds.length ? await db.recaps.bulkGet(recapIds) : []
  const tasks = hits.filter((h) => h.kind === 'task')
  const taskRows = tasks.length ? await db.tasks.bulkGet(tasks.map((h) => h.source.id)) : []
  const ids = [...new Set(hits.filter((h) => h.kind !== 'task').map((h) => h.source.id))]
  const sessions = await db.sessions.bulkGet(ids)
  return hits.filter((h) => {
    if (h.kind === 'task') {
      const row = taskRows[tasks.indexOf(h)]
      return row && row.revision === h.taskRevision
    }
    const s = sessions[ids.indexOf(h.source.id)]
    return (
      s &&
      (h.kind !== 'recap' || recaps[recapIds.indexOf(s.id)]?.generation === h.generation) &&
      (s.gaps.length ? JSON.stringify(s.gaps) : '') === h.gaps &&
      (s.transcriptRevision ?? 0) === (h.source.transcriptRevision ?? 0) &&
      s.title === h.source.title &&
      s.endedAt === h.source.endedAt &&
      !!s.saveIncomplete === !!h.source.saveIncomplete &&
      !!s.endMinutesLimited === !!h.source.endMinutesLimited &&
      (h.kind !== 'summary' || summaryParts(s)[h.ids[0] ?? -1] === h.text)
    )
  })
}
