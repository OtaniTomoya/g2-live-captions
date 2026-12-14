import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  AppDB,
  addUsage,
  appendCue,
  appendSegments,
  createSession,
  deleteAllData,
  deleteSession,
  finalizeSession,
  heartbeat,
  lastAlive,
  listSessions,
  loadModes,
  localDay,
  persists,
  RESTORE_WINDOW_MS,
  recoverSessions,
  reorderModes,
  type SessionRow,
  saveMode,
  sessionDetail,
  takeDailyCall,
  usageOn,
} from '../src/db'
import { BUILTIN_MODES, CAPTIONS_ONLY, newCustomMode } from '../src/modes'

let db: AppDB
let n = 0
beforeEach(() => {
  db = new AppDB(`t${n++}`)
})
afterEach(async () => {
  await db.delete()
})

const session = (id: string, at: number): SessionRow => ({
  id,
  modeId: 'conversation',
  modeName: '会話',
  startedAt: at,
  endedAt: null,
  lastActiveAt: at,
  state: {
    cueState: 'on',
    cuePausedUntil: null,
    summary: '',
    summarizedThrough: 0,
    recordingDesired: true,
    lastRecapAt: null,
    prepNote: '',
  },
  gaps: [],
  llmCalls: 0,
  costUsd: 0,
})

describe('modes table', () => {
  it('seeds built-ins once, keeps edits, rejects captions-only', async () => {
    expect((await loadModes(db)).map((m) => m.id)).toEqual(BUILTIN_MODES.map((m) => m.id))
    const c = { ...newCustomMode('c1', 10), name: '面接' }
    await saveMode(db, c)
    await saveMode(db, { ...BUILTIN_MODES[0]!, name: '会議' })
    const ms = await loadModes(db)
    expect(ms.map((m) => m.name)).toEqual(['会議', '傾聴', '講義', '討論', '面接'])
    await expect(saveMode(db, CAPTIONS_ONLY)).rejects.toThrow()
    await expect(saveMode(db, { ...c, name: '' })).rejects.toThrow()
  })
  it('reorder persists', async () => {
    await loadModes(db)
    await reorderModes(db, ['debate', 'lecture', 'listening', 'conversation'])
    expect((await loadModes(db)).map((m) => m.id)).toEqual(['debate', 'lecture', 'listening', 'conversation'])
  })
  it('skips corrupt rows', async () => {
    await loadModes(db)
    await db.modes.put({ id: 'bad' } as never)
    expect((await loadModes(db)).some((m) => m.id === 'bad')).toBe(false)
  })
  it('persists(): 字幕のみ and 保存しない never persist', () => {
    expect(persists(CAPTIONS_ONLY)).toBe(false)
    expect(persists({ ...newCustomMode('x', 1), noSave: true })).toBe(false)
    expect(persists(BUILTIN_MODES[0]!)).toBe(true)
  })
})

describe('sessions', () => {
  it('finalize is idempotent; empty sessions are deleted', async () => {
    await createSession(db, session('a', 1000))
    expect(await finalizeSession(db, 'a', 2000)).toBe('deleted')
    expect(await finalizeSession(db, 'a', 2000)).toBe('missing')
    await createSession(db, session('b', 1000))
    await appendSegments(db, [{ sessionId: 'b', at: 1100, text: 'こんにちは', speaker: 'other' }], 1100)
    expect(await finalizeSession(db, 'b', 3000)).toBe('saved')
    expect(await finalizeSession(db, 'b', 4000)).toBe('already')
    expect((await db.sessions.get('b'))?.endedAt).toBe(3000)
  })
  it('a session with only a cue is saved', async () => {
    await createSession(db, session('c', 1000))
    await appendCue(db, { sessionId: 'c', at: 1500, kind: 'cue', label: '回答', text: 't', trigger: 'q', quiet: false })
    expect(await finalizeSession(db, 'c', 2000)).toBe('saved')
  })
  it('recovery offers the newest unfinished session within 15 min and finalizes the rest', async () => {
    const now = 10 * RESTORE_WINDOW_MS
    await createSession(db, session('old', now - RESTORE_WINDOW_MS - 1))
    await appendSegments(
      db,
      [{ sessionId: 'old', at: now - RESTORE_WINDOW_MS - 1, text: 'x', speaker: 'self' }],
      now - RESTORE_WINDOW_MS - 1,
    )
    await createSession(db, session('fresh', now - 60_000))
    await appendSegments(db, [{ sessionId: 'fresh', at: now - 60_000, text: 'y', speaker: 'self' }], now - 60_000)
    await createSession(db, session('fresh2', now - 120_000))
    await appendSegments(db, [{ sessionId: 'fresh2', at: now - 120_000, text: 'z', speaker: 'self' }], now - 120_000)
    const offer = await recoverSessions(db, now)
    expect(offer?.id).toBe('fresh')
    expect((await db.sessions.get('old'))?.endedAt).not.toBeNull()
    expect((await db.sessions.get('fresh2'))?.endedAt).not.toBeNull()
    expect((await db.sessions.get('fresh'))?.endedAt).toBeNull()
  })
  it('recovery (owner 2026-12-14): a paused row is offered at any age; interrupted rows only within 15 min', async () => {
    const now = 1000 * RESTORE_WINDOW_MS
    const paused = (id: string, at: number): SessionRow => {
      const r = session(id, at)
      return { ...r, state: { ...r.state, recordingDesired: false } }
    }
    const withSeg = async (row: SessionRow) => {
      await createSession(db, row)
      await appendSegments(
        db,
        [{ sessionId: row.id, at: row.lastActiveAt, text: 'x', speaker: 'self' }],
        row.lastActiveAt,
      )
    }
    await withSeg(paused('pausedOld', now - 50 * RESTORE_WINDOW_MS))
    await withSeg(session('lostOld', now - RESTORE_WINDOW_MS - 1))
    expect((await recoverSessions(db, now))?.id).toBe('pausedOld')
    expect((await db.sessions.get('lostOld'))?.endedAt).toBe(now - RESTORE_WINDOW_MS - 1)
    // Several eligible rows: only the newest (by last alive time) is offered, the rest finalized.
    await withSeg(session('lostFresh', now - 60_000))
    expect((await recoverSessions(db, now))?.id).toBe('lostFresh')
    expect((await db.sessions.get('pausedOld'))?.endedAt).not.toBeNull()
  })
  it('heartbeat counts as alive: last alive = max(lastActiveAt, aliveAt) for the window and the finalize time', async () => {
    const now = 1000 * RESTORE_WINDOW_MS
    await createSession(db, session('hb', now - 3 * RESTORE_WINDOW_MS))
    await appendSegments(db, [{ sessionId: 'hb', at: 1, text: 'x', speaker: 'self' }], now - 3 * RESTORE_WINDOW_MS)
    await heartbeat(db, 'hb', now - 60_000)
    expect(lastAlive((await db.sessions.get('hb')) as SessionRow)).toBe(now - 60_000)
    expect((await recoverSessions(db, now))?.id).toBe('hb')
    expect(await recoverSessions(db, now + RESTORE_WINDOW_MS)).toBeNull()
    expect((await db.sessions.get('hb'))?.endedAt).toBe(now - 60_000)
  })
  it('checkpointing via appends extends the restore window', async () => {
    await createSession(db, session('s', 0))
    await appendSegments(
      db,
      [{ sessionId: 's', at: RESTORE_WINDOW_MS, text: 'a', speaker: 'other' }],
      RESTORE_WINDOW_MS,
    )
    expect((await recoverSessions(db, RESTORE_WINDOW_MS + 60_000))?.id).toBe('s')
  })
  it('detail returns ordered segments and cues; list shows finished only; delete removes children', async () => {
    await createSession(db, session('d', 0))
    await appendSegments(
      db,
      [
        { sessionId: 'd', at: 20, text: '2', speaker: 'other' },
        { sessionId: 'd', at: 10, text: '1', speaker: 'self' },
      ],
      20,
    )
    await createSession(db, session('e', 5))
    const det = await sessionDetail(db, 'd')
    expect(det?.segments.map((s) => s.text)).toEqual(['1', '2'])
    expect(await listSessions(db)).toEqual([])
    await finalizeSession(db, 'd', 30)
    expect((await listSessions(db)).map((s) => s.id)).toEqual(['d'])
    await deleteSession(db, 'd')
    expect(await db.segments.count()).toBe(0)
  })
})

describe('usage + delete all', () => {
  const oneSlot = (at: number, signal?: AbortSignal) =>
    takeDailyCall(
      db,
      () => at,
      () => 1,
      signal,
    )

  it('a cancelled reservation rolls back even if cancellation arrives while writing', async () => {
    const controller = new AbortController()
    db.usage.hook('creating', () => {
      controller.abort()
    })
    await expect(oneSlot(0, controller.signal)).rejects.toThrow()
    expect((await usageOn(db, 0)).llmCalls).toBe(0)
  })

  it('a corrupt counter cannot grant calls or be replaced by a new allowance', async () => {
    const day = localDay(0)
    await db.usage.put({ day, llmCalls: -1, costUsd: 0 })
    await expect(oneSlot(0)).rejects.toThrow()
    expect((await db.usage.get(day))?.llmCalls).toBe(-1)
  })

  it('concurrent callers share the last slot and a different day cannot reset it', async () => {
    const at = new Date(2026, 11, 14, 23, 59).getTime()
    const slots = await Promise.all(Array.from({ length: 4 }, () => oneSlot(at)))
    expect(slots.filter((r) => r.ok)).toHaveLength(1)
    expect((await oneSlot(at + 120_000)).ok).toBe(true)
    expect((await oneSlot(at)).ok).toBe(false)
  })

  it('never loops or spends a slot if the clock changes again during the one local retry', async () => {
    let now = new Date(2026, 11, 14, 12).getTime()
    let attempts = 0
    db.usage.hook('creating', () => {
      attempts++
      now += 86_400_000
    })
    await expect(
      takeDailyCall(
        db,
        () => now,
        () => 1,
      ),
    ).rejects.toThrow()
    expect(attempts).toBe(2)
    expect(await db.usage.count()).toBe(0)
  })

  it('accumulates per local day', async () => {
    const t = new Date(2026, 11, 14, 23, 0).getTime()
    await addUsage(db, t, 1, 0.01)
    await addUsage(db, t + 60_000, 2, 0.02)
    const u = await usageOn(db, t)
    expect(u.llmCalls).toBe(3)
    expect(localDay(t)).toBe('2026-12-14')
    expect((await usageOn(db, t + 2 * 3600_000)).llmCalls).toBe(0)
  })
  it('upgrades a v2 database without losing a conversation or starting deletion', async () => {
    const old = new Dexie(db.name)
    old.version(2).stores({
      modes: 'id, order',
      sessions: 'id, startedAt, endedAt, modeId',
      segments: '++id, sessionId, [sessionId+at]',
      cues: '++id, sessionId, [sessionId+at]',
      usage: 'day',
      minutes: '++id, sessionId, [sessionId+at]',
    })
    await old.table('sessions').add(session('kept', 1))
    old.close()
    expect(await db.sessions.get('kept')).toEqual(session('kept', 1))
    expect(await db.deletion.count()).toBe(0)
  })

  it('a stale full erase cannot clear a newer request or newer conversations', async () => {
    await createSession(db, session('kept', 1))
    await expect(deleteAllData(db, [], 'old')).rejects.toThrow()
    await db.deletion.add({ scope: 'all', id: 'new' })
    await expect(deleteAllData(db, [], 'old')).rejects.toThrow()
    expect(await db.deletion.get('all')).toEqual({ scope: 'all', id: 'new' })
    expect(await db.sessions.count()).toBe(1)
  })

  it('deleteAllData clears everything', async () => {
    await loadModes(db)
    await createSession(db, session('x', 0))
    await addUsage(db, 0, 1, 0)
    await deleteAllData(db)
    expect(await db.modes.count()).toBe(0)
    expect(await db.sessions.count()).toBe(0)
    expect(await db.usage.count()).toBe(0)
  })
})
