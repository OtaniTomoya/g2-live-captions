import Dexie from 'dexie'
import { containsCredential, type Settings } from './config'
import { type AppDB, localDay, type SegmentRow } from './db'
import {
  anchorPoints,
  checkEvidence,
  planRecap,
  recapCalls,
  recapPrompt,
  type SavedPoint,
  synthesize,
  type Turn,
  usableSpeech,
  verificationPrompt,
} from './recap'

export interface FolderRequest {
  folderId: string
  revision: string | undefined
  members: { id: string; revision: number }[]
  generation: string | undefined
  settingsVersion: number
}
export interface Overview {
  folderId: string
  generation: string
  at: number
  points: SavedPoint[]
  uncited: { sessionId: string; from: number; to: number }[]
}

export type Weekly = Pick<Overview, 'at' | 'points' | 'uncited'>
export type OverviewRequest = FolderRequest | (Pick<FolderRequest, 'settingsVersion' | 'members'> & { day: string })
export type Scope = { day: string } | { folderId: string }

export function weekDates(day: string) {
  const date = new Date(day + 'T12:00:00')
  const midnight = (offset: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset).getTime()
  return { start: midnight(-6), end: midnight(1) }
}

async function membership(db: AppDB, scope: Scope) {
  const query =
    'day' in scope
      ? db.sessions.where('startedAt').between(weekDates(scope.day).start, weekDates(scope.day).end)
      : db.sessions.where('folderId').equals(scope.folderId)
  const rows = (await query.toArray()).filter((s) => s.endedAt !== null)
  rows.sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return { rows, members: rows.map((row) => ({ id: row.id, revision: row.transcriptRevision ?? 0 })) }
}

// Called inside both the daily reservation and publication transactions.
export function overviewCurrent(db: AppDB, r: OverviewRequest, now: () => number) {
  return db.transaction('r', [db.folders, db.sessions, db.overviews, db.deletion, db.recapSettings], async () => {
    if ('folderId' in r) {
      const folder = await db.folders.get(r.folderId)
      if (
        !folder ||
        folder.revision !== r.revision ||
        (await db.overviews.get(r.folderId))?.generation !== r.generation
      )
        return false
    }
    if (
      (await db.deletion.get('all')) ||
      ((await db.recapSettings.get('preferences'))?.version ?? 0) !== r.settingsVersion
    )
      return false
    const { members } = await membership(db, r)
    if ('day' in r && r.day !== localDay(now())) return false
    return (
      members.length === r.members.length &&
      members.every((m, i) => m.id === r.members[i]?.id && m.revision === r.members[i]?.revision)
    )
  })
}

const tables = (db: AppDB) => [db.sessions, db.folders, db.overviews, db.segments, db.recapSettings, db.deletion]
export function overviewData(db: AppDB, scope: Scope) {
  return db.transaction('r', tables(db), async () => {
    const folder = 'folderId' in scope ? await db.folders.get(scope.folderId) : undefined
    if (('folderId' in scope && !folder) || (await db.deletion.get('all'))) return null
    const { rows, members } = await membership(db, scope)
    const overview = folder && (await db.overviews.get(folder.id))
    const settingsVersion = (await db.recapSettings.get('preferences'))?.version ?? 0
    const request: OverviewRequest =
      'day' in scope
        ? { day: scope.day, members, settingsVersion }
        : {
            folderId: scope.folderId,
            revision: folder?.revision,
            members,
            generation: overview?.generation,
            settingsVersion,
          }
    const segments: SegmentRow[] = []
    const windows: Turn[][] = []
    const invalid: SegmentRow[] = []
    const missing: typeof rows = []
    for (const [index, row] of rows.entries()) {
      const speech = await db.segments
        .where('[sessionId+at]')
        .between([row.id, Dexie.minKey], [row.id, Dexie.maxKey])
        .toArray()
      if (!speech.length) missing.push(row)
      const problem = speech.find((s) => !usableSpeech(s))
      if (problem) invalid.push(problem)
      else
        for (const window of planRecap(speech, row.gaps, row.participants ?? []).windows) {
          windows.push(
            window.map((t) => ({ ...t, turn: t.turn + segments.length, speaker: `会話${index + 1}/${t.speaker}` })),
          )
        }
      for (const segment of speech) segments.push(segment)
    }
    return {
      request,
      folder,
      overview,
      rows,
      segments,
      windows,
      missing,
      invalid,
      calls: recapCalls(windows.length),
      interrupted: rows.some((r) => r.gaps.length > 0),
      incomplete: rows.some((r) => r.saveIncomplete),
    }
  })
}

const context =
  '会話番号は時系列順。話者記号は会話ごとに独立し、同一人物とは推測しない。各話題の進展、訂正、決定、未解決事項を会話横断で整理。gapBeforeや記録の欠落を推測で補わない。'
export async function buildOverview(
  db: AppDB,
  request: OverviewRequest,
  settings: Settings,
  now: () => number,
  active: () => boolean,
  call: (system: string, data: unknown, design?: boolean, verify?: boolean) => Promise<string>,
  budget: (total: number) => Promise<boolean>,
) {
  const data = await overviewData(db, request)
  if (!data || !(await overviewCurrent(db, request, now)) || !active()) return '対象の会話または期間が変更されました。'
  const { segments, windows, calls, incomplete, interrupted } = data
  if (data.invalid.length) return '長すぎる発言や空の発言を訂正してください。'
  if (!calls || ('folderId' in request && data.missing.length))
    return '発言のない会話があります。内容を確認してください。'
  if (segments.some((s) => containsCredential(s.editedText ?? s.text, settings)))
    return 'キーを含む可能性があるため送信できません。'
  if (!(await budget(calls))) return '必要な回数が今日の残り回数を超えています。'
  const send = async (system: string, input: object, verify = false) => {
    const raw = await call(
      ('day' in request ? '直近7日間の主な話題と未解決事項を根拠に沿ってまとめる。期限超過や完了は推測しない。' : '') +
        context +
        system,
      { ...input, incomplete, interrupted },
      false,
      verify,
    )
    if (containsCredential(raw, settings)) throw new Error('invalid')
    return raw
  }
  const points = await synthesize(
    windows,
    (input) => send(recapPrompt, input),
    false,
    (list) => {
      if (list.some((p) => containsCredential(p.text, settings))) throw new Error('invalid')
    },
  )
  const uncited = await checkEvidence(windows, points, (input) => send(verificationPrompt, input, true))
  const anchored = anchorPoints(points, segments)
  const result: Weekly = {
    points: anchored,
    uncited: uncited.map(({ from, to }) => ({
      sessionId: segments[from - 1]!.sessionId,
      from: segments[from - 1]!.at,
      to: segments[to - 1]!.at,
    })),
    at: now(),
  }
  if ('day' in request) {
    if (!(await overviewCurrent(db, request, now)) || !active()) return '会話または期間が変更されました。'
    return result
  }
  const saved = await db
    .transaction('rw', tables(db), async () => {
      if (!active() || !(await overviewCurrent(db, request, now))) return false
      const sources = anchored.flatMap((p) => p.sources)
      const rows = await db.segments.bulkGet(sources.map((s) => s.id))
      const ids = new Set(request.members.map((m) => m.id))
      if (
        !sources.every(({ start, quote }, i) => {
          const row = rows[i]
          return (
            row && ids.has(row.sessionId) && (row.editedText ?? row.text).slice(start, start + quote.length) === quote
          )
        })
      )
        return false
      await db.overviews.put({
        folderId: request.folderId,
        generation: crypto.randomUUID(),
        ...result,
      })
      if (!active()) throw new Error('cancelled')
      return true
    })
    .catch((error) => {
      if (!active()) throw error
      return '概要を保存できませんでした。端末の空き容量を確認してください。再作成には追加料金がかかる場合があります。'
    })
  if (typeof saved === 'string') return saved
  return saved ? null : 'フォルダが変更されたため保存しませんでした。'
}
