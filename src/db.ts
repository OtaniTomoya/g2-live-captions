import Dexie, { type EntityTable, liveQuery, type Table } from 'dexie'
import { z } from 'zod'
import type { RecordingLink, Removal } from './audio/archive-groups'
import { unlinkRecording } from './audio/archive-unlink'
import type { ConversationAI } from './config'
import { hasVisibleText } from './file-text'
import { ambiguousFolderMode, BUILTIN_MODES, isCaptionsOnly, type Mode, ModeSchema } from './modes'
import type { Recap, RecapSettings, SavedPoint } from './recap'
import type { Retention } from './retention'
import type { Speaker } from './stt/types'
import type { Status, TaskRow } from './tasks'

/** Local DB (SPEC §3, §10): modes, sessions with checkpoints, transcript, cues, daily usage. */

export type { Speaker } from './stt/types'
export type CueState = 'on' | 'quiet' | 'paused' | 'off'

export interface SessionState {
  readonly lensOff?: boolean
  readonly ai?: ConversationAI
  readonly cueState: CueState
  /** ms epoch; cue state `paused` (10分停止) ends then. */
  readonly cuePausedUntil: number | null
  /** Running summary (SPEC §6): parts ≤ 1200 chars each; since-recap part after a `-- last recap --` line. */
  readonly summary: string
  /** Segments with id ≤ this are folded into `summary`; the rest form the unsummarized buffer. */
  readonly summarizedThrough: number
  readonly recordingDesired: boolean
  readonly lastRecapAt: number | null
  /** The session context (SPEC §6.1), fixed at start; field name kept for stored rows. */
  readonly prepNote: string
  /** Live minutes (SPEC §18.2): finals with at ≤ this are covered; absent on old rows = 0. */
  readonly minutesThroughAt?: number
}

export interface Participant {
  readonly id: string
  readonly name: string
}
interface AutoMemory {
  launch: string
  consent: string
}
export interface PostRequest {
  memory?: AutoMemory
  localReason?: string
  id: string
  destination?: string | undefined
  sessionCap: number
}
export interface PostJob {
  memory?: AutoMemory & { generation?: string; state: 'skipped' | 'uncertain' | 'acknowledged' }
  id: string
  revision: number
  destination?: string | undefined
  phase: 'queued' | 'sending' | 'local' | 'done' | 'stopped'
  spent: number
  total?: number
  message?: string
  title?: string
  attempts: number
}
export interface SessionRow {
  readonly oneDriveDocument?: import('./onedrive-send').OneDriveRecord
  readonly driveDocument?: import('./drive-send').DriveRecord
  readonly obsOutcome?: 'unconfirmed' | 'verified' | 'skipped' | 'failed' | 'paused' | 'pauseFailed'
  readonly davOutcome?: 'unconfirmed' | 'verified' | 'skipped' | 'failed' | 'paused' | 'pauseFailed'
  readonly githubOutcome?: 'unconfirmed' | 'created' | 'skipped' | 'failed' | 'unsafe' | 'access' | 'revokeFailed'
  readonly folderOutcome?: 'unconfirmed' | 'verified' | 'permission' | 'conflict' | 'skipped'
  readonly vaultOutcome?: 'unconfirmed' | 'saved' | 'skipped' | 'duplicate' | 'changed' | 'full' | 'invalid'
  readonly hindsightSkipped?: boolean
  readonly hindsight?: import('./hindsight-send').HindsightRecord
  readonly speechContext?: readonly import('./stt/hosted-tags').SpeechContext[]
  readonly ringNotes?: readonly string[]
  readonly mergeId?: string
  /** §79 uses import time for ordering and retention. */
  readonly imported?: 'text'
  readonly referencesAllowed?: boolean | undefined
  readonly inboxConsent?: string | undefined
  readonly speakerRecapPending?: true | undefined
  readonly speakersReviewed?: boolean | undefined
  readonly hideAutoTitle?: boolean
  readonly previousSharing?: NonNullable<PostJob['memory']>['state']
  readonly postCalls?: number
  readonly post?: PostJob | undefined
  readonly marks?: Partial<Record<'出来事' | 'アイデア' | 'ブックマーク' | 'cue', number[]>>
  readonly peopleLinks?: Readonly<Record<string, string>>
  readonly participants?: readonly Participant[]
  readonly liveSpeakerRevision?: number
  readonly transcriptRevision?: number
  readonly id: string
  readonly modeId: string
  readonly modeName: string
  readonly folderId?: string
  readonly title?: string
  readonly startedAt: number
  /** null = unfinished (live, paused or interrupted). */
  readonly endedAt: number | null
  /** End omitted some older pending speech under the §18.2 limit. */
  readonly endMinutesLimited?: boolean
  /** A failed append discarded rows beyond the §10 retry bound. */
  readonly saveIncomplete?: boolean
  /** Last checkpoint time (any write of segments, cues or state). */
  readonly lastActiveAt: number
  /** Last heartbeat while recording (SPEC §10); absent on rows that never got one. Not indexed. */
  readonly aliveAt?: number
  readonly state: SessionState
  /** Recording gaps (platform suspend), marked in the transcript. */
  readonly gaps: readonly { readonly from: number; readonly to: number }[]
  readonly llmCalls: number
  readonly costUsd: number | null
  readonly estimate?: Estimate
}

export interface SegmentRow {
  readonly source?: 'tab' | undefined
  readonly joinedToPrevious?: boolean | undefined
  readonly participantId?: string | undefined
  readonly editedText?: string | undefined
  id?: number
  readonly sessionId: string
  readonly at: number
  readonly text: string
  readonly speaker: Speaker
}

export interface CueRow {
  readonly code?: string
  id?: number
  readonly sessionId: string
  readonly at: number
  readonly kind: 'cue' | 'action' | 'summary'
  /** Lens/history label without brackets, e.g. 回答 or a quick action's label. */
  readonly label: string
  readonly text: string
  readonly trigger: string
  /** Shown only on phone/history (cue state quiet). */
  readonly quiet: boolean
}

export type MinuteKind = 'topic' | 'qa' | 'todo'

/** Live minutes item (SPEC §18): `answer` only for qa ('' = 未回答). */
export interface MinuteRow {
  readonly accepted?: { revision: number; sources: SavedPoint['sources'] }
  revision?: number
  status?: Status | undefined
  id?: number
  readonly sessionId: string
  readonly at: number
  readonly kind: MinuteKind
  readonly text: string
  readonly answer: string
}

export interface UsageRow {
  readonly greeted?: boolean
  readonly searchCalls?: number
  readonly autoSearchCalls?: number
  /** Local day YYYY-MM-DD. */
  readonly day: string
  readonly llmCalls: number
  readonly costUsd: number | null
  readonly estimate?: Estimate
}

/** Older builds wrote zero without pricing, even when a provider could charge (SPEC §12). */
function withStoredEstimate<T extends SessionRow | UsageRow>(row: T) {
  const usd = row.costUsd
  if (usd === null || (Number.isFinite(usd) && usd > 0)) return row
  return { ...row, costUsd: null }
}

export const RESTORE_WINDOW_MS = 15 * 60 * 1000

/** Last time the session is known to have been alive: max(last checkpoint, heartbeat) (SPEC §10). */
export function lastAlive(s: Pick<SessionRow, 'lastActiveAt' | 'aliveAt'>): number {
  return Math.max(s.lastActiveAt, s.aliveAt ?? Number.NEGATIVE_INFINITY)
}

export interface VoiceClock {
  id: 'clock'
  at: number
  logical?: number
  origin?: number
  tick?: number
  invalid?: string[]
}
export interface VoiceProfile {
  expiresAt?: number
  elapsedDeadline?: number
  id: string
  modeId: string
  self: boolean
  name: string
  revision: string
  consentAt: number
  vector: Float32Array
}
export class AppDB extends Dexie {
  voiceClock!: EntityTable<VoiceClock, 'id'>
  voices!: EntityTable<VoiceProfile, 'id'>
  voiceModel!: EntityTable<{ id: 'state'; request?: string; revision?: string; generation?: string }, 'id'>
  voiceFiles!: AppDB['speechFiles']
  speechModel!: EntityTable<{ id: 'state'; request?: string; revision?: string }, 'id'>
  speechFiles!: EntityTable<{ path: string; bytes: ArrayBuffer }, 'path'>
  script!: EntityTable<import('./script').ScriptRow, 'id'>
  reminders!: EntityTable<import('./reminders').Reminder, 'id'>
  briefPreferences!: EntityTable<{ id: 'home'; day: string }, 'id'>
  lensPreferences!: EntityTable<{ id: 'calendar'; view: 'day' | 'week' | 'month' }, 'id'>
  meetings!: EntityTable<import('./meeting').Meeting, 'sessionId'>
  chats!: EntityTable<import('./chat-history').SavedChat, 'id'>
  noteEpoch!: EntityTable<{ id: 'current'; token: string }, 'id'>
  modeFiles!: Table<{ modeId: string; fileId: string }, [string, string]>
  fileFolders!: EntityTable<Folder, 'id'>
  files!: EntityTable<import('./files').LocalFile, 'id'>
  fileBodies!: EntityTable<{ id: string; body: string; kind?: 'xlsx' }, 'id'>
  cards!: EntityTable<import('./memory-store').MemoryCard, 'id'>
  notes!: EntityTable<import('./notes').Note, 'id'>
  places!: import('dexie').Table<import('./place').Place, string>
  memoryGrants!: EntityTable<{ id: 'agent'; generation: string }, 'id'>
  placeConsent!: EntityTable<{ id: 'location'; generation: string }, 'id'>
  readonly retentionHolds = new Map<symbol, string>()
  readonly placeErrors = new EventTarget()
  readonly retentionChanges = new EventTarget()
  retention!: EntityTable<Retention, 'id'>
  readonly estimateChanges = new EventTarget()
  recaps!: EntityTable<Recap, 'sessionId'>
  recapSettings!: EntityTable<RecapSettings, 'id'>
  overviews!: EntityTable<import('./folder-overview').Overview, 'folderId'>
  folders!: EntityTable<Folder, 'id'>
  modes!: EntityTable<Mode, 'id'>
  obsEpoch!: EntityTable<{ id: string; revision: string | null }, 'id'>
  googleTasksEpoch!: EntityTable<{ id: string; revision: string | null }, 'id'>
  todoistEpoch!: EntityTable<{ id: string; revision: string | null }, 'id'>
  cheslyDigest!: Table<import('./digest-ledger').DigestLedger, 'current'>
  cheslyDaily!: Table<import('./chesly-daily').DailyLedger, 'current'>
  dashboard!: Table<import('./dashboard-permission').DashboardPermission, 'current'>
  caldavEpoch!: EntityTable<{ id: string; revision: string | null }, 'id'>
  davEpoch!: EntityTable<{ id: string; revision: string | null }, 'id'>
  obsGrants!: EntityTable<import('./github-grants').GithubGrant, 'mode'>
  davGrants!: EntityTable<import('./github-grants').GithubGrant, 'mode'>
  githubEpoch!: EntityTable<{ id: string; revision: string | null }, 'id'>
  githubGrants!: EntityTable<import('./github-grants').GithubGrant, 'mode'>
  folderGrants!: EntityTable<import('./folder-grants').FolderGrant, 'mode'>
  vault!: EntityTable<import('./vault').VaultNote, 'id'>
  recordingLinks!: EntityTable<RecordingLink, 'group'>
  recordingRemovals!: EntityTable<Removal, 'group'>
  audioInfo!: EntityTable<import('./audio/archive').RecordingInfo, 'sessionId'>
  audioChunks!: Table<import('./audio/archive-pages').StoredBlock, [string, number]>
  sessions!: EntityTable<SessionRow, 'id'>
  segments!: EntityTable<SegmentRow, 'id'>
  cues!: EntityTable<CueRow, 'id'>
  usage!: EntityTable<UsageRow, 'day'>
  taskSelections!: EntityTable<import('./task-links').Selection, 'service'>
  taskLinks!: EntityTable<import('./task-links').TaskLink, 'local'>
  tasks!: EntityTable<TaskRow, 'id'>
  minutes!: EntityTable<MinuteRow, 'id'>
  deletion!: EntityTable<{ scope: 'all' | 'privacy'; id: string }, 'scope'>

  constructor(name = 'g2lc') {
    super(name)
    this.version(1).stores({
      modes: 'id, order',
      sessions: 'id, startedAt, endedAt, modeId',
      segments: '++id, sessionId, [sessionId+at]',
      cues: '++id, sessionId, [sessionId+at]',
      usage: 'day',
    })
    this.version(2).stores({ minutes: '++id, sessionId, [sessionId+at]' })
    this.version(3).stores({ deletion: 'scope' })
    this.version(4).stores({ folders: 'id, &key', sessions: 'id, startedAt, endedAt, modeId, folderId' })
    this.version(5).stores({ tasks: 'id,sessionId,&minuteId' })
    this.version(6).stores({ recaps: 'sessionId', recapSettings: 'id' })
    this.version(7).stores({ retention: 'id' })
    this.version(8).stores({ places: 'sessionId', placeConsent: 'id' })
    this.version(9).stores({ notes: 'id', noteEpoch: 'id' })
    this.version(10).stores({ files: 'id', fileBodies: 'id' })
    this.version(11).stores({ modeFiles: '[modeId+fileId],modeId,fileId' })
    this.version(12).stores({ chats: 'id,at' })
    this.version(13).stores({ overviews: 'folderId' })
    this.version(14).stores({ fileFolders: 'id,&key', files: 'id,folderId' })
    this.version(15).stores({ cards: 'id' })
    this.version(19).stores({ reminders: 'id,at' })
    this.version(25).stores({ voices: 'id,modeId' })
    this.version(33).stores({ obsEpoch: 'id', obsGrants: 'mode' })
    this.version(35).stores({ googleTasksEpoch: 'id' })
    this.version(36).stores({ todoistEpoch: 'id' })
    this.version(42).stores({ cheslyDigest: 'id' })
    this.version(41).stores({ tasks: 'id,sessionId,&minuteId,due' })
    this.version(40).stores({ cheslyDaily: 'id' })
    this.version(39).stores({ recaps: 'sessionId,at' })
    this.version(38).stores({ dashboard: 'id' })
    this.version(37).stores({ caldavEpoch: 'id' })
    this.version(34).stores({
      taskSelections: 'service,&generation',
      taskLinks: 'local,generation,&[generation+remote]',
    })
    this.version(32).stores({ davEpoch: 'id', davGrants: 'mode' })
    this.version(31).stores({ githubEpoch: 'id', githubGrants: 'mode' })
    this.version(30).stores({ folderGrants: 'mode' })
    this.version(29).stores({ files: 'id,folderId,&vaultId' })
    this.version(28).stores({ vault: 'id,&sessionId,created' })
    this.version(27).stores({ recordingLinks: 'group,sessionId,&[sessionId+origin]', recordingRemovals: 'group' })
    this.version(26).stores({ voices: 'id,modeId,expiresAt', voiceClock: 'id' })
    this.version(24).stores({ voiceModel: 'id', voiceFiles: 'path' })
    this.version(23).stores({ audioInfo: 'sessionId,samples', audioChunks: '[sessionId+seq],sessionId' })
    this.version(22).stores({ memoryGrants: 'id' })
    this.version(21).stores({ speechModel: 'id', speechFiles: 'path' })
    this.version(20).stores({ script: 'id' })
    this.version(18).stores({ briefPreferences: 'id' })
    this.version(17).stores({ lensPreferences: 'id' })
    this.version(16).stores({ meetings: 'sessionId' })
  }
}

/** Seeds built-in modes once; returns all valid modes sorted by order. Corrupt rows are skipped. */
export async function loadModes(db: AppDB): Promise<Mode[]> {
  if ((await db.modes.count()) === 0)
    await db.transaction('rw', db.modes, async () => {
      if ((await db.modes.count()) === 0) await db.modes.bulkPut(BUILTIN_MODES.map((m) => ({ ...m })))
    })
  const rows = await db.modes.orderBy('order').toArray()
  return rows.flatMap((r) => {
    const p = ModeSchema.safeParse(r)
    return p.success && !isCaptionsOnly(p.data) ? [p.data] : []
  })
}

export async function saveMode(db: AppDB, m: Mode): Promise<void> {
  if (isCaptionsOnly(m)) throw new Error('captions-only is not stored')
  await db.transaction('rw', [db.modes, db.folderGrants, db.githubGrants, db.davGrants, db.obsGrants], async () => {
    const mode = ModeSchema.parse(m)
    if (mode.vaultAuto) mode.vaultAuto.revision = crypto.randomUUID()
    await db.modes.put(mode)
    for (const grants of [db.folderGrants, db.githubGrants, db.davGrants, db.obsGrants]) {
      await grants.delete(m.id)
      const others = await db.modes.bulkGet(await grants.toCollection().primaryKeys())
      for (const other of others) {
        if (other && ambiguousFolderMode(mode, [other])) await grants.delete(other.id)
      }
    }
  })
}

export async function deleteMode(db: AppDB, id: string): Promise<void> {
  await db.transaction(
    'rw',
    [db.modes, db.modeFiles, db.voices, db.folderGrants, db.githubGrants, db.davGrants, db.obsGrants],
    async () => {
      await db.obsGrants.delete(id)
      await db.davGrants.delete(id)
      await db.githubGrants.delete(id)
      await db.folderGrants.delete(id)
      await db.voices.where({ modeId: id }).delete()
      await db.modes.delete(id)
      await db.modeFiles.where({ modeId: id }).delete()
    },
  )
}

/** Persist a new order (drag reorder). */
export async function reorderModes(db: AppDB, ids: readonly string[]): Promise<void> {
  await db.transaction('rw', db.modes, async () => {
    for (const [i, id] of ids.entries()) await db.modes.update(id, { order: i })
  })
}

/** Whether a session in this mode is persisted at all (SPEC §7, §10). */
export function persists(m: Mode): boolean {
  return !isCaptionsOnly(m) && !m.noSave
}

export async function createSession(db: AppDB, row: SessionRow): Promise<void> {
  await db.sessions.add(row)
}

export function appendSessionNote(db: AppDB, id: string, text: string) {
  return db.transaction('rw', db.sessions, async () => {
    const session = await db.sessions.get(id)
    if (session?.endedAt !== null || !text.trim() || text.length > 400) throw new Error('Invalid session note')
    const notes = session.ringNotes ?? []
    if (notes.length >= 50) throw new Error('Note limit')
    const ringNotes = [...notes, text]
    await db.sessions.update(id, { ringNotes })
    return ringNotes
  })
}

export async function appendSegments(db: AppDB, rows: readonly SegmentRow[], at: number) {
  const sid = rows[0]?.sessionId
  if (!sid) return []
  return db.transaction('rw', db.segments, db.sessions, async () => {
    const keys = await db.segments.bulkAdd(
      rows.map((r) => ({ ...r })),
      { allKeys: true },
    )
    await db.sessions.update(sid, { lastActiveAt: at })
    return keys
  })
}

export async function appendCue(db: AppDB, row: CueRow): Promise<void> {
  await db.transaction('rw', db.cues, db.sessions, async () => {
    await db.cues.add({ ...row })
    await db.sessions.update(row.sessionId, { lastActiveAt: row.at })
  })
}

/** Retried cue rows (SPEC §10), in order, in one transaction: all or none land. */
export async function appendCues(db: AppDB, rows: readonly CueRow[]): Promise<void> {
  if (rows.length === 0) return
  await db.transaction('rw', db.cues, db.sessions, async () => {
    for (const row of rows) await db.cues.add({ ...row })
    const last = rows[rows.length - 1] as CueRow
    await db.sessions.update(last.sessionId, { lastActiveAt: Math.max(...rows.map((r) => r.at)) })
  })
}

/** Minutes rows (SPEC §18.3), in order, in one transaction: all or none land. */
export async function appendMinutes(db: AppDB, rows: readonly MinuteRow[]): Promise<void> {
  if (rows.length === 0) return
  await db.transaction('rw', db.minutes, async () => {
    await db.minutes.bulkAdd(rows.map((r) => ({ ...r })))
  })
}

/** End catch-up (SPEC §18.2): appended only while the saved row still exists; false = skipped. */
export async function appendMinutesIfSaved(db: AppDB, rows: readonly MinuteRow[]): Promise<boolean> {
  const sid = rows[0]?.sessionId
  if (!sid) return false
  return db.transaction('rw', db.sessions, db.minutes, async () => {
    if (!(await db.sessions.get(sid))) return false
    await db.minutes.bulkAdd(rows.map((r) => ({ ...r })))
    return true
  })
}

export async function checkpoint(
  db: AppDB,
  id: string,
  patch: Pick<SessionRow, 'speechContext' | 'state' | 'gaps' | 'costUsd' | 'saveIncomplete'>,
  at: number,
): Promise<void> {
  // A queued snapshot can predate a committed reservation. Never restore its count or estimate.
  const { state, gaps, saveIncomplete } = patch
  await db.sessions.update(id, {
    state,
    gaps,
    lastActiveAt: at,
    ...(patch.speechContext && { speechContext: patch.speechContext }),
    ...(saveIncomplete ? { saveIncomplete: true } : {}),
  })
}

/** Heartbeat (SPEC §10): liveness only, no other field touched. */
export async function heartbeat(db: AppDB, id: string, at: number): Promise<void> {
  await db.sessions.update(id, { aliveAt: at })
}

export type FinalizeResult = 'saved' | 'savedWithMinutesJob' | 'deleted' | 'already' | 'missing'

// Do not let a failed delete leave a readable snapshot. Use separate transactions so
// a rolled-back cleanup cannot undo the redaction. A concurrent deletion always wins.
export async function discardMeeting(db: AppDB, id: string) {
  try {
    await db.meetings.delete(id)
  } catch {
    await db.meetings.update(id, { text: '' }).catch(() => {})
    await db.meetings.delete(id).catch(() => {})
  }
}

/**
 * Idempotent by session id (SPEC §10): sets endedAt once; a session with no segments, cues or notes
 * is deleted instead of saved.
 */
export async function finalizeSession(
  db: AppDB,
  id: string,
  at: number,
  pendingMinutes?: { limited: boolean; sessionCap: number },
  processing?: PostRequest,
  expectVault = false,
): Promise<FinalizeResult> {
  const result = await db.transaction<FinalizeResult>(
    'rw',
    db.sessions,
    db.segments,
    db.cues,
    db.places,
    db.audioInfo,
    async () => {
      const s = await db.sessions.get(id)
      if (!s) return 'missing'
      if (s.endedAt !== null) return 'already'
      const speech = await db.segments.where('sessionId').equals(id).count()
      if (
        !speech &&
        !s.speechContext?.length &&
        !(await db.audioInfo.get(id)) &&
        !s.ringNotes?.length &&
        !(await db.cues.where('sessionId').equals(id).count())
      ) {
        await db.places.delete(id)
        await db.sessions.delete(id)
        return 'deleted'
      }
      // A live call may have taken the last slot after the snapshot used to plan End.
      const schedule = pendingMinutes && validCallCount(s.llmCalls) && s.llmCalls < pendingMinutes.sessionCap
      const post: PostJob | undefined =
        processing && speech
          ? {
              id: processing.id,
              ...(processing.memory && { memory: { ...processing.memory, state: 'skipped' as const } }),
              revision: s.transcriptRevision ?? 0,
              phase: 'queued',
              spent: 0,
              attempts: 0,
              ...(processing.localReason
                ? { message: processing.localReason }
                : !validCallCount(s.llmCalls) || s.llmCalls >= processing.sessionCap
                  ? { message: '会話のAI利用上限を確認してください。端末内でのみ整理しました。' }
                  : {}),
              destination:
                validCallCount(s.llmCalls) && s.llmCalls < processing.sessionCap ? processing.destination : undefined,
            }
          : undefined
      await db.sessions.update(id, {
        endedAt: at,
        ...(expectVault ? { vaultOutcome: 'unconfirmed' as const } : {}),
        ...(post && { post }),
        ...(schedule && pendingMinutes.limited ? { endMinutesLimited: true } : {}),
      })
      return schedule ? 'savedWithMinutesJob' : 'saved'
    },
  )
  if (result === 'deleted') {
    try {
      await db.transaction('rw', db.sessions, db.recordingLinks, async () => {
        if (!(await db.sessions.get(id))) await db.recordingLinks.where('sessionId').equals(id).delete()
      })
    } catch {
      // No audio was committed, so there is no remote interval to remove.
    }
  }
  // Session recovery must not depend on temporary calendar storage.
  await discardMeeting(db, id)
  return result
}

/**
 * App start (SPEC §10, owner decision 2026-12-14): a session the user paused (recordingDesired
 * false) is eligible at any age; one lost while recording only within RESTORE_WINDOW_MS of its
 * last alive time. Returns the newest eligible unfinished session; every other unfinished one is
 * finalized at its last alive time.
 */
export async function recoverSessions(db: AppDB, now: number): Promise<SessionRow | null> {
  const open = (await db.sessions.toArray())
    .filter((s) => s.endedAt === null)
    .sort((a, b) => lastAlive(b) - lastAlive(a))
  const eligible = (s: SessionRow) => {
    if (!s.state.recordingDesired) return true
    const at = lastAlive(s)
    return now >= at && now - at <= RESTORE_WINDOW_MS
  }
  let offer: SessionRow | null = null
  for (const s of open) {
    if (offer === null && eligible(s)) offer = withStoredEstimate(s)
    else await finalizeSession(db, s.id, lastAlive(s))
  }
  return offer
}

export async function sessionDetail(
  db: AppDB,
  id: string,
): Promise<{
  session: SessionRow
  segments: SegmentRow[]
  cues: CueRow[]
  minutes: MinuteRow[]
  recap?: Recap
  tasks: TaskRow[]
} | null> {
  return db.transaction('r', [db.sessions, db.segments, db.cues, db.minutes, db.tasks, db.recaps], async () => {
    const session = await db.sessions.get(id)
    if (!session) return null
    const range = [
      [id, Dexie.minKey],
      [id, Dexie.maxKey],
    ] as const
    const [segments, cues, minutes, tasks, recap] = await Promise.all([
      db.segments
        .where('[sessionId+at]')
        .between(...range)
        .toArray(),
      db.cues
        .where('[sessionId+at]')
        .between(...range)
        .toArray(),
      db.minutes
        .where('[sessionId+at]')
        .between(...range)
        .toArray(),
      db.tasks.where('sessionId').equals(id).toArray(),
      db.recaps.get(id),
    ])
    return { session: withStoredEstimate(session), segments, cues, minutes, tasks, ...(recap ? { recap } : {}) }
  })
}

/** Finished sessions, newest first. */
export async function listSessions(db: AppDB): Promise<SessionRow[]> {
  return (await db.sessions.orderBy('startedAt').reverse().toArray())
    .filter((s) => s.endedAt !== null)
    .map(withStoredEstimate)
}

export function validSessionTitle(title: string): boolean {
  return Array.from(title).length <= 80 && !/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(title)
}

export async function renameSession(
  db: AppDB,
  id: string,
  before: string | undefined,
  draft: string,
): Promise<boolean> {
  const title = draft.trim()
  if (!validSessionTitle(title)) throw new Error('Invalid session title')
  return db.transaction('rw', [db.sessions, db.deletion], async () => {
    if (await db.deletion.get('all')) return false
    const row = await db.sessions.get(id)
    if (!row || row.endedAt === null || row.title !== before) return false
    await db.sessions.update(id, { title: title || undefined, hideAutoTitle: true })
    return true
  })
}

export async function deleteSession(db: AppDB, id: string): Promise<void> {
  await db.transaction(
    'rw',
    [
      db.sessions,
      db.segments,
      db.cues,
      db.minutes,
      db.tasks,
      db.taskLinks,
      db.recaps,
      db.places,
      db.overviews,
      db.folders,
      db.meetings,
      db.audioInfo,
      db.audioChunks,
      db.recordingLinks,
      db.recordingRemovals,
    ],
    async () => {
      await invalidateFolder(db, (await db.sessions.get(id))?.folderId)
      await db.places.delete(id)
      await db.meetings.delete(id)
      await db.audioChunks.where('sessionId').equals(id).delete()
      await db.audioInfo.delete(id)
      await unlinkRecording(db, id)
      await db.recaps.delete(id)
      const tasks = db.tasks.where('sessionId').equals(id)
      await db.taskLinks.bulkDelete(await tasks.primaryKeys())
      await tasks.delete()
      await db.segments.where('sessionId').equals(id).delete()
      await db.cues.where('sessionId').equals(id).delete()
      await db.minutes.where('sessionId').equals(id).delete()
      await db.sessions.delete(id)
    },
  )
}

export function localDay(at: number): string {
  const d = new Date(at)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** A day change or a lowered cap invalidates a pending write. Not a storage failure. */
class AllowanceChanged extends Error {}

export function validCallCount(count: number): boolean {
  return Number.isSafeInteger(count) && count >= 0
}

const EstimateSchema = z.object({
  epoch: z.string().min(1),
  subtotal: z.number().nonnegative(),
  priced: z.number().int().nonnegative(),
  end: z.boolean().optional(),
})
type Estimate = z.infer<typeof EstimateSchema>
function storedEstimate(row: UsageRow | SessionRow) {
  const result = EstimateSchema.safeParse(row.estimate)
  if (!result.success) return
  const e = result.data
  if (e.priced > row.llmCalls + Number(!!e.end) || (e.priced === 0) !== (e.subtotal === 0)) return
  return e
}

export interface Receipt {
  settle?: (usd: number) => Promise<void>
}

function ledger(row: UsageRow | SessionRow): Estimate {
  const stored = storedEstimate(row)
  if (stored) return stored
  const previous = row.llmCalls > 0 ? withStoredEstimate(row).costUsd : null
  return { epoch: crypto.randomUUID(), subtotal: previous ?? 0, priced: previous === null ? 0 : row.llmCalls }
}

export function partialEstimate(row: UsageRow | SessionRow) {
  const e = storedEstimate(row)
  if (
    !e ||
    row.costUsd !== null ||
    !validCallCount(row.llmCalls) ||
    !validCallCount(e.priced) ||
    !Number.isFinite(e.subtotal) ||
    e.subtotal <= 0
  )
    return null
  const missing = row.llmCalls + Number(!!e.end) - e.priced
  return missing > 0 ? { usd: e.subtotal, missing } : null
}

function credit(row: UsageRow | SessionRow | undefined, epoch: string | undefined, usd: number) {
  const e = row && storedEstimate(row)
  if (!row || !e || !epoch || e.epoch !== epoch || !validCallCount(row.llmCalls) || !validCallCount(e.priced)) return
  const total = row.llmCalls + Number(!!e.end)
  const priced = e.priced + 1
  const subtotal = e.subtotal + usd
  if (priced > total || !Number.isFinite(subtotal) || subtotal <= 0) return
  return { estimate: { ...e, priced, subtotal }, costUsd: priced === total ? subtotal : null }
}

function settlement(db: AppDB, day: string, dayEpoch: string, id: string | null, sessionEpoch: string | undefined) {
  let used = false
  return async (usd: number) => {
    if (used || !Number.isFinite(usd) || usd <= 0) return
    used = true
    let refresh = false
    await db.transaction('rw', db.usage, db.sessions, db.deletion, async () => {
      if (await db.deletion.get('all')) return
      const daily = credit(await db.usage.get(day), dayEpoch, usd)
      if (!daily) return
      await db.usage.update(day, daily)
      if (id !== null && sessionEpoch) {
        const session = await db.sessions.get(id)
        const update = credit(session, sessionEpoch, usd)
        refresh = !!update && session?.endedAt !== null
        if (update) await db.sessions.update(id, update)
      }
    })
    if (refresh) db.estimateChanges.dispatchEvent(new Event('change'))
  }
}

interface ReservationChecks {
  readonly receipt?: Receipt | undefined
  readonly endSessionId?: string
  readonly markDispatch?: () => Promise<void>
  readonly recapSources?: () => Promise<boolean>
  readonly historySources?: () => Promise<boolean>
  readonly validate?: () => void
  /** Only live AI requests have a session budget. A null id keeps its count in memory. */
  readonly session?: { id: string | null; calls: number; cap: () => number }
}

/** Commit all applicable counters together before transport, including across controllers. */
export async function takeDailyCall(
  db: AppDB,
  now: () => number,
  cap: () => number,
  signal?: AbortSignal,
  { validate, session, historySources, recapSources, receipt, endSessionId, markDispatch }: ReservationChecks = {},
): Promise<{ ok: boolean; row: UsageRow; sessionCalls?: number }> {
  const check = () => {
    signal?.throwIfAborted()
    validate?.()
  }
  const id = session?.id ?? null
  const tables = recapSources
    ? [
        db.usage,
        db.sessions,
        db.deletion,
        db.memoryGrants,
        db.recaps,
        db.recapSettings,
        db.modes,
        db.folders,
        db.overviews,
      ]
    : historySources
      ? [db.usage, db.sessions, db.deletion]
      : id === null && !endSessionId
        ? [db.usage]
        : [db.usage, db.sessions]
  let settle: Receipt['settle']
  const attempt = () =>
    db.transaction('rw', tables, async () => {
      check()
      if (recapSources && !(await recapSources())) throw new Error('recap changed')
      if (historySources && !(await historySources())) throw new Error('history changed')
      const cur = await usageOn(db, now())
      let calls = session?.calls ?? 0
      let estimate: Estimate | undefined
      if (endSessionId) {
        const stored = await db.sessions.get(endSessionId)
        if (stored && stored.endedAt !== null && validCallCount(stored.llmCalls))
          estimate = { ...ledger(stored), end: true }
      }
      if (session && !validCallCount(session.calls)) throw new Error('Invalid session usage')
      if (id !== null) {
        const stored = await db.sessions.get(id)
        if (!stored || stored.endedAt !== null || !validCallCount(stored.llmCalls))
          throw new Error('Invalid session usage')
        calls = Math.max(calls, stored.llmCalls)
        if (receipt) estimate = ledger(stored)
      }
      check()
      if (localDay(now()) !== cur.day) throw new AllowanceChanged()
      if (cur.llmCalls >= cap() || (session && calls >= session.cap()))
        return { ok: false, row: cur, ...(session && { sessionCalls: calls }) }
      const row = { ...cur, llmCalls: cur.llmCalls + 1, costUsd: null, ...(receipt && { estimate: ledger(cur) }) }
      await db.usage.put(row)
      await markDispatch?.()
      if (id !== null) {
        const updated = await db.sessions.update(id, {
          llmCalls: calls + 1,
          costUsd: null,
          ...(estimate && { estimate }),
        })
        if (updated !== 1) throw new Error('Missing session')
      }
      if (endSessionId && estimate) await db.sessions.update(endSessionId, { costUsd: null, estimate })
      // Throw inside the transaction so a late cancellation, rollover or lower cap undoes both writes.
      check()
      if (localDay(now()) !== row.day || row.llmCalls > cap() || (session && calls >= session.cap()))
        throw new AllowanceChanged()
      if (receipt && row.estimate)
        settle = settlement(db, row.day, row.estimate.epoch, id ?? endSessionId ?? null, estimate?.epoch)
      return { ok: true, row, ...(session && { sessionCalls: calls + 1 }) }
    })
  const result = await attempt().catch((e) => {
    if (e instanceof AllowanceChanged) return attempt()
    throw e
  })
  if (result.ok && receipt && settle) receipt.settle = settle
  if (result.ok && endSessionId) db.estimateChanges.dispatchEvent(new Event('change'))
  return result
}

export async function usageOn(db: AppDB, at: number): Promise<UsageRow> {
  const day = localDay(at)
  const row = await db.usage.get(day)
  if (row === undefined) return { day, llmCalls: 0, costUsd: null }
  if (row.day !== day || !validCallCount(row.llmCalls)) throw new Error('Invalid daily usage')
  return withStoredEstimate(row)
}

/** Display only. Both phone tabs can remain mounted while other callers reserve a slot. */
export function nextMidnight(at: number) {
  const d = new Date(at)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime()
}

export function watchDailyUsage(db: AppDB, now: () => number, update: (row: UsageRow | null | undefined) => void) {
  let sub: { unsubscribe(): void } | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let midnight = 0
  let day = ''
  let stopped = false
  let unavailable = false
  const restart = () => {
    if (stopped) return
    sub?.unsubscribe()
    clearTimeout(timer)
    const at = now()
    day = localDay(at)
    update(undefined)
    sub = liveQuery(() => usageOn(db, at).catch(() => null)).subscribe((row) => {
      if (day !== localDay(now())) return restart()
      unavailable = row === null
      update(row)
    })
    // Calendar midnight (including 23/25-hour days). A suspended WebView can miss this timer.
    midnight = nextMidnight(at)
    timer = setTimeout(restart, midnight - at)
  }
  restart()
  return {
    refresh: restart,
    refreshIfNeeded() {
      const at = now()
      if (unavailable || day !== localDay(at) || midnight !== nextMidnight(at)) restart()
    },
    dispose() {
      stopped = true
      clearTimeout(timer)
      sub?.unsubscribe()
    },
  }
}

/** Clear local tables and optionally re-seed built-in modes in the same transaction (I-146). */
export async function deleteAllData(db: AppDB, seed: readonly Mode[] = [], id?: string): Promise<void> {
  await db.transaction('rw', db.tables, async () => {
    // A stale retry cannot remove data added after another attempt finished.
    if ((await db.deletion.get('all'))?.id !== id) throw new Error('deletion changed')
    await db.cheslyDigest.clear()
    await Promise.all([
      db.deletion.clear(),
      db.sessions.clear(),
      db.audioChunks.clear(),
      db.audioInfo.clear(),
      db.recordingLinks.clear(),
      db.recordingRemovals.clear(),
      db.meetings.clear(),
      db.lensPreferences.clear(),
      db.reminders.clear(),
      db.script.clear(),
      db.voices.clear(),
      db.voiceClock.clear(),
      db.voiceModel.clear(),
      db.voiceFiles.clear(),
      db.speechModel.clear(),
      db.speechFiles.clear(),
      db.briefPreferences.clear(),
      db.places.clear(),
      db.vault.clear(),
      db.obsEpoch.put({ id: 'current', revision: null }),
      db.googleTasksEpoch.put({ id: 'current', revision: null }),
      db.todoistEpoch.put({ id: 'current', revision: null }),
      db.cheslyDigest.put({ id: 'current', generation: crypto.randomUUID(), grant: null, last: null }),
      db.cheslyDaily.put({ id: 'current', generation: crypto.randomUUID(), grant: null, last: null }),
      db.dashboard.put({ id: 'current', state: 'off', generation: crypto.randomUUID() }),
      db.caldavEpoch.put({ id: 'current', revision: null }),
      db.davEpoch.put({ id: 'current', revision: null }),
      db.obsGrants.clear(),
      db.davGrants.clear(),
      db.githubEpoch.put({ id: 'current', revision: null }),
      db.githubGrants.clear(),
      db.folderGrants.clear(),
      db.notes.clear(),
      db.cards.clear(),
      db.chats.clear(),
      db.modeFiles.clear(),
      db.files.clear(),
      db.fileFolders.clear(),
      db.fileBodies.clear(),
      db.noteEpoch.put({ id: 'current', token: crypto.randomUUID() }),
      db.placeConsent.clear(),
      db.memoryGrants.clear(),
      db.folders.clear(),
      db.overviews.clear(),
      db.segments.clear(),
      db.cues.clear(),
      db.modes.clear(),
      db.usage.clear(),
      db.minutes.clear(),
      db.tasks.clear(),
      db.taskLinks.clear(),
      db.taskSelections.clear(),
      db.recaps.clear(),
      db.recapSettings.clear(),
      db.retention.clear(),
    ])
    if (seed.length > 0) await db.modes.bulkPut([...seed])
  })
}

async function invalidateFolder(db: AppDB, id: string | undefined) {
  if (!id) return
  await db.overviews.delete(id)
  await db.folders.update(id, { revision: crypto.randomUUID() })
}
export interface Folder {
  readonly revision?: string
  readonly id: string
  readonly name: string
  readonly key: string
}
export type FolderChange =
  | { type: 'save'; before: Folder | null; name: string }
  | { type: 'delete'; before: Folder }
  | { type: 'move'; destination: Folder | null; rows: readonly Pick<SessionRow, 'id' | 'folderId' | 'title'>[] }

export function folderKey(name: string) {
  const key = name.normalize('NFKC').trim().toLowerCase()
  const visible = key.replace(/[\p{Default_Ignorable_Code_Point}\u2800]/gu, '').trim()
  return validSessionTitle(name.trim()) && visible !== 'すべて' && visible !== '未分類' ? visible : ''
}

export async function changeFolder(
  db: AppDB,
  change: FolderChange,
  active: () => boolean,
): Promise<'invalid' | 'duplicate' | 'changed' | 'saved'> {
  return db.transaction('rw', [db.folders, db.sessions, db.deletion, db.overviews], async () => {
    const folder = change.type === 'move' ? change.destination : change.before
    if ((await db.deletion.get('all')) || !active()) return 'changed'
    if (folder && (await db.folders.get(folder.id))?.name !== folder.name) return 'changed'
    if (change.type === 'save') {
      const name = change.name.trim()
      const key = folderKey(name)
      if (!key) return 'invalid'
      const existing = await db.folders.where('key').equals(key).first()
      if (existing && existing.id !== folder?.id) return 'duplicate'
      if (!active()) return 'changed'
      if (folder) await db.folders.update(folder.id, { name, key })
      else await db.folders.add({ id: crypto.randomUUID(), name, key })
    } else if (change.type === 'delete') {
      if (!active()) return 'changed'
      await db.sessions.where('folderId').equals(change.before.id).modify({ folderId: undefined })
      await db.overviews.delete(change.before.id)
      await db.folders.delete(change.before.id)
    } else {
      const ids = change.rows.map((row) => row.id)
      if (!ids.length || new Set(ids).size !== ids.length) return 'changed'
      const rows = await db.sessions.bulkGet(ids)
      if (
        !active() ||
        rows.some(
          (row, i) =>
            !row ||
            row.endedAt === null ||
            row.folderId !== change.rows[i]?.folderId ||
            row.title !== change.rows[i]?.title,
        )
      )
        return 'changed'
      const affected = new Set(rows.map((r) => r?.folderId).filter((id) => id !== folder?.id))
      if (affected.size) affected.add(folder?.id)
      for (const id of affected) await invalidateFolder(db, id)
      await db.sessions.bulkUpdate(ids.map((key) => ({ key, changes: { folderId: folder?.id } })))
    }
    return 'saved'
  })
}

export function participantLabel(people: readonly Participant[] = [], id?: string) {
  const index = people.findIndex((p) => p.id === id)
  const person = people[index]
  return person ? `話者${index + 1}・${person.name}` : undefined
}

export { hasVisibleText }
export const participantName = z.string().refine(validSessionTitle).trim().refine(hasVisibleText)
export const correction = z
  .string()
  .refine((value) => !/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value) && Array.from(value).length <= 2000)
  .trim()
  .refine(hasVisibleText)
const roster = z.array(z.object({ id: z.uuid(), name: participantName }))
const revisions = z.array(
  z.object({ id: z.int().positive(), participantId: z.uuid().optional(), editedText: correction.optional() }),
)
export type TranscriptEdit = z.infer<typeof revisions>[number]

export class TranscriptExpired extends Error {}

export async function acknowledgeSpeakers(db: AppDB, id: string, revision: number, active: () => boolean) {
  return db.transaction('rw', db.sessions, db.deletion, async () => {
    const row = await db.sessions.get(id)
    if (!row || row.endedAt === null || (row.transcriptRevision ?? 0) !== revision || (await db.deletion.get('all')))
      return false
    await db.sessions.update(id, { speakersReviewed: true })
    if (!active()) throw new TranscriptExpired('expired')
    return true
  })
}

export async function saveTranscript(
  db: AppDB,
  id: string,
  revision: number,
  people: readonly Participant[],
  edits: readonly TranscriptEdit[],
  active: () => boolean,
) {
  const names = roster.safeParse(people)
  const input = revisions.safeParse(edits)
  if (!names.success || !input.success) return 'invalid'
  const ids = new Set(names.data.map((p) => p.id))
  const changes = new Map(input.data.map((e) => [e.id, e]))
  if (
    ids.size !== people.length ||
    changes.size !== edits.length ||
    input.data.some((e) => e.participantId && !ids.has(e.participantId))
  )
    return 'invalid'
  return db.transaction(
    'rw',
    [db.sessions, db.segments, db.deletion, db.recaps, db.folders, db.overviews],
    async () => {
      const session = await db.sessions.get(id)
      if (
        !session ||
        session.endedAt === null ||
        (session.transcriptRevision ?? 0) !== revision ||
        (await db.deletion.get('all'))
      )
        return 'changed'
      const rows = await db.segments.where('sessionId').equals(id).toArray()
      const updates = []
      let reassigned = false
      for (const row of rows) {
        const key = row.id!
        const edit = changes.get(key)
        changes.delete(key)
        const participantId = edit
          ? edit.participantId
          : row.participantId && ids.has(row.participantId)
            ? row.participantId
            : undefined
        const editedText = edit ? (edit.editedText === row.text ? undefined : edit.editedText) : row.editedText
        if (participantId !== row.participantId) reassigned = true
        if (participantId !== row.participantId || editedText !== row.editedText)
          updates.push({ key, changes: { participantId, editedText } })
      }
      if (changes.size) return 'changed'
      if (!active()) return 'expired'
      if (updates.length || JSON.stringify(session.participants ?? []) !== JSON.stringify(names.data)) {
        await invalidateFolder(db, session.folderId)
        await db.recaps.delete(id)
        if (updates.length) await db.segments.bulkUpdate(updates)
        const attributionChanged =
          JSON.stringify(session.participants ?? []) !== JSON.stringify(names.data) || reassigned
        await db.sessions.update(id, {
          participants: names.data,
          ...(session.peopleLinks && {
            peopleLinks: Object.fromEntries(Object.entries(session.peopleLinks).filter(([id]) => ids.has(id))),
          }),
          transcriptRevision: revision + 1,
          post: undefined,
          ...(session.post?.memory && { previousSharing: session.post.memory.state }),
          ...(session.post?.spent && { postCalls: session.post.spent }),
          ...(attributionChanged && { speakersReviewed: undefined, speakerRecapPending: true }),
        })
        if (!active()) throw new TranscriptExpired('expired')
      }
      return 'saved'
    },
  )
}

export async function changeMerge(
  db: AppDB,
  rows: readonly SessionRow[],
  action: 'join' | 'split',
  active: () => boolean,
): Promise<'changed' | 'saved'> {
  const ids = new Set(rows.map((row) => row.id))
  const groups = new Set(rows.map((row) => row.mergeId))
  if (ids.size < 2 || ids.size !== rows.length || (action === 'split' && (groups.size !== 1 || groups.has(undefined))))
    return 'changed'
  groups.delete(undefined)
  return db.transaction('rw', [db.sessions, db.deletion], async () => {
    if ((await db.deletion.get('all')) || !active()) return 'changed'
    const current = await db.sessions.bulkGet([...ids])
    if (
      current.some(
        (row, i) =>
          !row ||
          row.endedAt === null ||
          (
            [
              'startedAt',
              'endedAt',
              'modeId',
              'modeName',
              'title',
              'folderId',
              'mergeId',
              'transcriptRevision',
            ] as const
          ).some((k) => row[k] !== rows[i]?.[k]),
      )
    )
      return 'changed'
    if (groups.size && (await db.sessions.filter((row) => groups.has(row.mergeId) && !ids.has(row.id)).first()))
      return 'changed'
    if (!active()) return 'changed'
    const mergeId = action === 'join' ? crypto.randomUUID() : undefined
    await db.sessions.bulkUpdate([...ids].map((key) => ({ key, changes: { mergeId } })))
    if (!active()) throw new Error()
    return 'saved'
  })
}
