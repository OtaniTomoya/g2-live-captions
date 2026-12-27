import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AppDB,
  appendCue,
  appendMinutesIfSaved,
  appendSegments,
  appendSessionNote,
  changeFolder,
  changeMerge,
  checkpoint,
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
  saveTranscript,
  sessionDetail,
  takeDailyCall,
  usageOn,
  watchDailyUsage,
} from '../src/db'
import { BUILTIN_MODES, CAPTIONS_ONLY, newCustomMode } from '../src/modes'
import { changeAction, changeTask, createTask } from '../src/tasks'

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

  const live = (app: AppDB, now: () => number, cap = () => 1) =>
    takeDailyCall(app, now, () => 20, undefined, { session: { id: 's', calls: 0, cap } })

  it('I-147 a stale unknown checkpoint cannot erase a completed estimate', async () => {
    const old = { ...session('s', 0), costUsd: null }
    await createSession(db, old)
    const other = new AppDB(db.name)
    try {
      expect((await live(other, () => 0)).ok).toBe(true)
      await other.sessions.update('s', { costUsd: 0.002 })
      await checkpoint(db, 's', old, 123)
      expect(await other.sessions.get('s')).toMatchObject({ llmCalls: 1, costUsd: 0.002, lastActiveAt: 123 })
    } finally {
      other.close()
    }
  })

  it('A11: two connections share a final session slot even across midnight and a stale checkpoint', async () => {
    const other = new AppDB(db.name)
    const old = { ...session('s', 0), costUsd: 0.23 }
    await createSession(db, old)
    try {
      const slots = await Promise.all([live(db, () => 0), live(other, () => 0)])
      expect(slots.filter((slot) => slot.ok)).toHaveLength(1)
      expect(slots.map((slot) => slot.sessionCalls)).toEqual([1, 1])
      const { state, gaps, llmCalls, costUsd } = old
      const snapshot = { state, gaps, llmCalls, costUsd }
      await checkpoint(other, 's', snapshot, 123)
      expect(await db.sessions.get('s')).toMatchObject({ llmCalls: 1, costUsd: null, lastActiveAt: 123 })
      expect((await live(other, () => 86_400_000)).ok).toBe(false)
      expect((await db.usage.toArray()).map((r) => r.llmCalls)).toEqual([1])
    } finally {
      other.close()
    }
  })

  it('A11: changing days during a session write retries locally with one debit in each budget', async () => {
    await createSession(db, session('s', 0))
    let time = 0
    db.sessions.hook('updating', () => {
      time = 86_400_000
    })
    expect(await live(db, () => time)).toMatchObject({ ok: true, sessionCalls: 1 })
    expect(await db.usage.toArray()).toMatchObject([{ day: localDay(86_400_000), llmCalls: 1 }])
    expect((await db.sessions.get('s'))?.llmCalls).toBe(1)
  })

  it('A11: lowering the cap during a session write restores both previous totals and estimates', async () => {
    const used = { llmCalls: 1, costUsd: 0.12 }
    await createSession(db, { ...session('s', 0), ...used })
    await db.usage.put({ day: localDay(0), ...used })
    let cap = 2
    db.sessions.hook('updating', () => {
      cap = 1
    })
    expect(
      await live(
        db,
        () => 0,
        () => cap,
      ),
    ).toMatchObject({ ok: false, sessionCalls: 1 })
    expect(await db.sessions.get('s')).toMatchObject(used)
    expect(await db.usage.get(localDay(0))).toMatchObject(used)
  })

  it('I-147 unpriced daily reservations leave the cost unknown without weakening the cap', async () => {
    const day = localDay(0)
    expect(await usageOn(db, 0)).toEqual({ day, llmCalls: 0, costUsd: null })
    expect(await oneSlot(0)).toEqual({ ok: true, row: { day, llmCalls: 1, costUsd: null } })
    expect(await db.usage.get(day)).toEqual({ day, llmCalls: 1, costUsd: null })
    expect(await oneSlot(0)).toEqual({ ok: false, row: { day, llmCalls: 1, costUsd: null } })
  })

  it('I-147 an unpriced call cannot leave a partial daily total on display', async () => {
    const day = localDay(0)
    await db.usage.put({ day, llmCalls: 2, costUsd: 0.002 })
    expect((await usageOn(db, 0)).costUsd).toBe(0.002)
    const taken = await takeDailyCall(
      db,
      () => 0,
      () => 3,
    )
    expect(taken).toEqual({ ok: true, row: { day, llmCalls: 3, costUsd: null } })
    expect((await db.usage.get(day))?.costUsd).toBeNull()
  })

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, undefined, '0.23'])(
    'I-147 reads stale or invalid stored cost %s as unknown, preserving counts and old data',
    async (costUsd) => {
      const row = { ...session('s', 0), llmCalls: 5, costUsd: costUsd as number }
      await db.sessions.add(row)
      await appendSegments(db, [{ sessionId: 's', at: 1, text: '練習', speaker: 'self' }], 1)
      await db.usage.put({ day: localDay(0), llmCalls: 5, costUsd: row.costUsd })
      const expected = { llmCalls: 5, costUsd: null }
      expect((await oneSlot(0)).ok).toBe(false)
      expect(await usageOn(db, 0)).toMatchObject(expected)
      expect(await recoverSessions(db, 1)).toMatchObject(expected)
      await finalizeSession(db, 's', 2)
      expect((await listSessions(db))[0]).toMatchObject(expected)
      expect((await sessionDetail(db, 's'))?.session).toMatchObject(expected)
      expect((await db.sessions.get('s'))?.costUsd).toBe(costUsd)
      expect((await db.usage.get(localDay(0)))?.costUsd).toBe(costUsd)
    },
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
    for (const at of [t, t + 60_000, t + 60_000]) {
      expect(
        (
          await takeDailyCall(
            db,
            () => at,
            () => 3,
          )
        ).ok,
      ).toBe(true)
    }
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
    await oneSlot(0)
    await deleteAllData(db)
    expect(await db.modes.count()).toBe(0)
    expect(await db.sessions.count()).toBe(0)
    expect(await db.usage.count()).toBe(0)
  })
})

describe('local folders', () => {
  const active = () => true
  const create = (name: string) => changeFolder(db, { type: 'save', before: null, name }, active)
  const saved = (id: string) => ({ ...session(id, 1), endedAt: 2 })
  it('upgrades v3 with unfiled records, preserving content and clearing folders on full deletion', async () => {
    const old = new Dexie(db.name)
    old.version(3).stores({ sessions: 'id, startedAt, endedAt, modeId', deletion: 'scope' })
    await old.table('sessions').add(saved('a'))
    old.close()
    expect(await db.sessions.get('a')).toEqual(saved('a'))
    expect(await create('　ＡＢＣ ')).toBe('saved')
    expect(await create('abc')).toBe('duplicate')
    for (const name of [
      '未分類',
      'すべて',
      '\u200b',
      'すべて\u200b',
      '\u2800',
      '未分類\u2800',
      '  ',
      '空\n白',
      'あ'.repeat(81),
    ])
      expect(await create(name)).toBe('invalid')
    const [folder] = await db.folders.toArray()
    if (!folder) throw new Error()
    expect(await changeFolder(db, { type: 'move', rows: [saved('a')], destination: folder }, active)).toBe('saved')
    expect(await db.sessions.get('a')).toEqual({ ...saved('a'), folderId: folder.id })
    await deleteAllData(db)
    expect(await db.folders.count()).toBe(0)
  })
  it('rejects a deleted destination for the whole batch and clears folders on a pending erase retry', async () => {
    const rows = [saved('a'), saved('b')]
    await db.sessions.bulkAdd(rows)
    await create('予定')
    const [folder] = await db.folders.toArray()
    if (!folder) throw new Error()
    expect(await changeFolder(db, { type: 'delete', before: folder }, active)).toBe('saved')
    await create('予定')
    expect(await changeFolder(db, { type: 'move', rows, destination: folder }, active)).toBe('changed')
    expect(await db.sessions.bulkGet(['a', 'b'])).toEqual(rows)
    await db.deletion.add({ scope: 'all', id: 'retry' })
    db.close()
    await db.open()
    await deleteAllData(db, [], 'retry')
    expect(await db.folders.count()).toBe(0)
    expect(await db.deletion.count()).toBe(0)
  })
  it('rejects stale sources, targets, expired screens, unfinished sessions and pending erasure atomically', async () => {
    const rows = [saved('a'), saved('b')]
    await db.sessions.bulkAdd([...rows, session('live', 1)])
    await create('仕事')
    const [folder] = await db.folders.toArray()
    if (!folder) throw new Error()
    const move = { type: 'move' as const, rows, destination: folder }
    for (const id of ['missing', 'live', 'a'])
      expect(await changeFolder(db, { ...move, rows: [saved('a'), saved(id)] }, active)).toBe('changed')
    await db.sessions.update('b', { title: '別件' })
    expect(await changeFolder(db, move, active)).toBe('changed')
    expect(await db.sessions.get('a')).toEqual(saved('a'))
    await db.sessions.update('b', { title: undefined })
    expect(await changeFolder(db, move, () => false)).toBe('changed')
    expect(await changeFolder(db, { ...move, rows: [saved('b')] }, active)).toBe('saved')
    expect(await changeFolder(db, move, active)).toBe('changed')
    expect(await db.sessions.get('a')).toEqual(saved('a'))
    await changeFolder(db, { type: 'save', before: folder, name: '会議' }, active)
    expect(await changeFolder(db, { ...move, rows: [saved('a')] }, active)).toBe('changed')
    expect(await changeFolder(db, { type: 'delete', before: folder }, active)).toBe('changed')
    await db.deletion.add({ scope: 'all', id: 'reset' })
    expect(await create('勉強')).toBe('changed')
    expect(
      await changeFolder(db, { ...move, destination: null, rows: [{ id: 'b', folderId: folder.id }] }, active),
    ).toBe('changed')
    expect((await db.sessions.get('b'))?.folderId).toBe(folder.id)
  })
})

describe('I-147 cost coverage', () => {
  const reserve = async (at: number, id: string | null = 's', end = false, app = db) => {
    const receipt: import('../src/db').Receipt = {}
    const check = end ? { endSessionId: 's' } : { session: { id, calls: 0, cap: () => 9 } }
    const result = await takeDailyCall(
      app,
      () => at,
      () => 9,
      undefined,
      { receipt, ...check },
    )
    expect(result.ok).toBe(true)
    return receipt.settle!
  }
  it('credits the original days, merges connections and counts End only in the daily budget', async () => {
    await createSession(db, session('s', 0))
    await appendSegments(db, [{ sessionId: 's', at: 1, text: '練習', speaker: 'self' }], 1)
    const other = new AppDB(db.name)
    try {
      const a = await reserve(0, 's', false, other)
      const b = await reserve(86400000)
      await b(2)
      expect(await db.sessions.get('s')).toMatchObject({ costUsd: null, estimate: { priced: 1, subtotal: 2 } })
      await finalizeSession(db, 's', 86400001, { limited: false, sessionCap: 9 })
      const end = await reserve(86400002, null, true)
      await Promise.all([end(3), a(1), a(10)])
      expect(await db.sessions.get('s')).toMatchObject({ costUsd: 6, llmCalls: 2, estimate: { end: true, priced: 3 } })
      expect((await db.usage.toArray()).map((r) => [r.llmCalls, r.costUsd])).toEqual([
        [1, 1],
        [2, 5],
      ])
    } finally {
      other.close()
    }
  })
  it('ignores late replies after erase and never adds a session for daily-only usage', async () => {
    await createSession(db, session('s', 0))
    const late = await reserve(0)
    await deleteAllData(db, [])
    await createSession(db, session('s', 0))
    const current = await reserve(0)
    await late(7)
    await current(1)
    await (await reserve(0, null))(2)
    expect((await db.sessions.get('s'))?.costUsd).toBe(1)
    expect((await usageOn(db, 0)).costUsd).toBe(3)
  })
})
it('skipping End at the daily cap leaves the known total intact', async () => {
  await createSession(db, { ...session('s', 0), llmCalls: 1, costUsd: 0.12 })
  await appendSegments(db, [{ sessionId: 's', at: 1, text: '練習', speaker: 'other' }], 1)
  await finalizeSession(db, 's', 10, { limited: false, sessionCap: 5 })
  const slot = await takeDailyCall(
    db,
    () => 10,
    () => 0,
    undefined,
    { endSessionId: 's', receipt: {} },
  )
  expect(slot.ok).toBe(false)
  expect(await db.sessions.get('s')).toMatchObject({ llmCalls: 1, costUsd: 0.12 })
})

it('reads a saved name and its assigned speech from the same transcript revision', async () => {
  await db.sessions.add({ ...session('s', 0), endedAt: 10 })
  const key = await db.segments.add({ sessionId: 's', at: 2, speaker: 'other', text: '原文' })
  const other = new AppDB(db.name)
  await other.open()
  const original = db.sessions.get.bind(db.sessions)
  let write: Promise<unknown> | undefined
  try {
    const spy = vi.spyOn(db.sessions, 'get').mockImplementationOnce(() =>
      original('s').then((row) => {
        write = other.transaction('rw!', other.sessions, other.segments, async () => {
          await other.sessions.update('s', { transcriptRevision: 1, participants: [{ id: 'p', name: '記録係' }] })
          await other.segments.update(key, { participantId: 'p', editedText: '訂正後' })
        })
        return row
      }),
    )
    const old = await sessionDetail(db, 's')
    spy.mockRestore()
    await write
    expect(old?.session.transcriptRevision).toBeUndefined()
    expect(old?.segments[0]?.participantId).toBeUndefined()
    expect(old?.segments[0]?.editedText).toBeUndefined()
    const current = await sessionDetail(db, 's')
    expect(current?.session.transcriptRevision).toBe(1)
    expect(current?.segments[0]).toMatchObject({ participantId: 'p', editedText: '訂正後', text: '原文' })
  } finally {
    other.close()
  }
})

describe('saved transcript transactions', () => {
  async function seed() {
    await db.sessions.bulkAdd([
      { ...session('s', 1), endedAt: 3 },
      { ...session('other', 1), endedAt: 3 },
    ])
    const [first, second, foreign] = await db.segments.bulkAdd(
      ['s', 's', 'other'].map((sessionId) => ({ sessionId, at: 2, speaker: 'other' as const, text: '保存した元の文' })),
      { allKeys: true },
    )
    return { first: first!, second: second!, foreign: foreign! }
  }
  const people = [
    { id: crypto.randomUUID(), name: '同名' },
    { id: crypto.randomUUID(), name: '同名' },
  ]
  const edit = (id: number) => ({ id, participantId: people[0]!.id, editedText: '訂正文' })
  it('serializes competing revisions across connections without losing late minutes or unrelated changes', async () => {
    const { first } = await seed()
    const other = new AppDB(db.name)
    try {
      await other.open()
      await db.sessions.update('s', { title: '変更後', costUsd: 0.15 })
      const [a, b] = await Promise.all(
        [db, other].map((app, i) =>
          saveTranscript(app, 's', 0, people, [{ ...edit(first), editedText: '修正' + i }], () => true),
        ),
      )
      expect([a, b].sort()).toEqual(['changed', 'saved'])
      await appendMinutesIfSaved(db, [{ sessionId: 's', kind: 'topic', at: 3, text: '話題', answer: '' }])
      const result = await sessionDetail(db, 's')
      expect(result?.session).toMatchObject({
        title: '変更後',
        costUsd: 0.15,
        transcriptRevision: 1,
        participants: people,
      })
      expect(result?.segments[0]).toMatchObject({
        text: '保存した元の文',
        editedText: a === 'saved' ? '修正0' : '修正1',
        speaker: 'other',
        participantId: people[0]!.id,
      })
      expect(result?.minutes).toHaveLength(1)
      expect(await saveTranscript(db, 's', 1, people.slice(1), [], () => true)).toBe('saved')
      expect((await db.segments.get(first))?.participantId).toBeUndefined()
      expect((await db.segments.get(first))?.editedText).toBeTruthy()
    } finally {
      other.close()
    }
  })
  it.each(['foreign', 'duplicate', 'deleted', 'live', 'erase', 'expired', 'empty', 'control', 'long', 'dangling'])(
    'rejects %s without partially changing the transcript',
    async (kind) => {
      const { first, second, foreign } = await seed()
      if (kind === 'deleted') await deleteSession(db, 's')
      if (kind === 'live') await db.sessions.update('s', { endedAt: null })
      if (kind === 'erase') await db.deletion.put({ scope: 'all', id: 'erase' })
      const names = people.map((p) => ({
        ...p,
        name:
          kind === 'empty'
            ? '\u2800\u200B'
            : kind === 'control'
              ? '\u202e文'
              : kind === 'long'
                ? '名'.repeat(81)
                : p.name,
      }))
      const edits = [edit(first), edit(kind === 'foreign' ? foreign : kind === 'duplicate' ? first : second)]
      if (kind === 'dangling') edits[1]!.participantId = crypto.randomUUID()
      const before = await db.segments.toArray()
      expect(await saveTranscript(db, 's', 0, names, edits, () => kind !== 'expired')).not.toBe('saved')
      expect(await db.segments.toArray()).toEqual(before)
      expect((await db.sessions.get('s'))?.transcriptRevision).toBeUndefined()
    },
  )
  it('rolls back both tables when the editor expires during writes', async () => {
    const { first } = await seed()
    const before = await db.segments.toArray()
    await expect(
      saveTranscript(db, 's', 0, people, [edit(first)], vi.fn().mockReturnValueOnce(true).mockReturnValue(false)),
    ).rejects.toThrow('expired')
    expect(await db.segments.toArray()).toEqual(before)
    expect(await db.sessions.get('s')).toEqual({ ...session('s', 1), endedAt: 3 })
  })
  it.each(['single', 'all'])('clears names, corrections and originals on %s deletion', async (kind) => {
    const { first } = await seed()
    expect(await saveTranscript(db, 's', 0, people, [edit(first)], () => true)).toBe('saved')
    if (kind === 'all') await deleteAllData(db)
    else await deleteSession(db, 's')
    expect(await db.sessions.get('s')).toBeUndefined()
    expect(await db.segments.where('sessionId').equals('s').count()).toBe(0)
  })
})
describe('actions and tasks', () => {
  const active = () => true
  async function seedAction() {
    await db.sessions.add({ ...session('source', 0), endedAt: 900 })
    const minuteId = (await db.minutes.add({
      sessionId: 'source',
      kind: 'todo',
      text: '資料を整理',
      at: 300,
      answer: '',
    }))!
    return { minuteId, sessionId: 'source', revision: 0 }
  }
  it('promotes a decision exactly once and cannot duplicate it from another view', async () => {
    const source = await seedAction()
    const other = new AppDB(db.name)
    try {
      await other.open()
      const results = await Promise.all([db, other].map((app) => changeAction(app, source, 'promote', active)))
      expect(results.sort()).toEqual(['changed', 'saved'])
      expect(await db.tasks.count()).toBe(1)
      const row = await db.tasks.where('minuteId').equals(source.minuteId).first()
      expect(row).toMatchObject({ title: '資料を整理', sessionId: 'source', status: 'open' })
    } finally {
      other.close()
    }
  })
  it('keeps a completed action through dismissal, restore, promotion and removal from the list', async () => {
    const source = await seedAction()
    for (const [revision, op] of (['done', 'dismiss', 'restore', 'promote'] as const).entries()) {
      expect(await changeAction(db, { ...source, revision }, op, active)).toBe('saved')
    }
    const task = await db.tasks.where('minuteId').equals(source.minuteId).first()
    expect(task?.status).toBe('done')
    expect((await db.minutes.get(source.minuteId))?.status).toBeUndefined()
    expect(await changeTask(db, task!, 'remove', active)).toBe('saved')
    expect((await db.minutes.get(source.minuteId))?.status).toBe('done')
    expect(await db.tasks.count()).toBe(0)
    expect(await changeTask(db, task!, 'reopen', active)).toBe('changed')
    expect(await db.tasks.count()).toBe(0)
  })
  it('rolls back both records on departure during promotion', async () => {
    const source = await seedAction()
    const original = await db.minutes.get(source.minuteId)
    await expect(
      changeAction(db, source, 'promote', vi.fn().mockReturnValueOnce(true).mockReturnValue(false)),
    ).rejects.toThrow('expired')
    expect(await db.tasks.count()).toBe(0)
    expect(await db.minutes.get(source.minuteId)).toEqual(original)
  })
  it.each(['erase', 'expired', 'removed', 'wrong', 'qa', 'unfinished'])('rejects %s promotions', async (kind) => {
    const source = await seedAction()
    if (kind === 'erase') await db.deletion.put({ scope: 'all', id: 'retry' })
    if (kind === 'removed') await deleteSession(db, 'source')
    if (kind === 'qa') await db.minutes.update(source.minuteId, { kind: 'qa' })
    if (kind === 'unfinished') await db.sessions.update('source', { endedAt: null })
    if (kind === 'wrong') source.sessionId = 'another'
    expect(await changeAction(db, source, 'promote', () => kind !== 'expired')).not.toBe('saved')
    expect(await db.tasks.count()).toBe(0)
  })
})
it.each(['delete', 'erase', 'recovery'] as const)(
  'removes linked tasks with their source and respects standalone tasks on %s',
  async (action) => {
    const source = { ...session('saved', 0), endedAt: 1200 }
    await db.sessions.add(source)
    const minuteId = (await db.minutes.add({ sessionId: 'saved', at: 200, kind: 'todo', text: '作業', answer: '' }))!
    const draft = {
      createdAt: 0,
      title: '日程を確認',
      category: '個人' as const,
      urgent: false,
      due: null,
      status: 'open' as const,
      revision: 1,
    }
    await db.tasks.bulkAdd([
      { ...draft, id: 'linked', sessionId: 'saved', minuteId },
      { ...draft, id: 'independent' },
    ])
    if (action === 'delete') await deleteSession(db, 'saved')
    else if (action === 'erase') await deleteAllData(db)
    else {
      await db.deletion.put({ scope: 'all', id: 'retry' })
      db.close()
      await db.open()
      await deleteAllData(db, [], 'retry')
    }
    expect(await db.tasks.toCollection().primaryKeys()).toEqual(action === 'delete' ? ['independent'] : [])
    expect(await db.minutes.count()).toBe(0)
    expect(await db.sessions.count()).toBe(0)
  },
)
it('upgrades v4 without changing existing minutes and allows multiple independent tasks but only one link', async () => {
  const old = new Dexie(db.name)
  old.version(4).stores({
    sessions: 'id, startedAt, endedAt, modeId, folderId',
    folders: 'id, &key',
    minutes: '++id, sessionId, [sessionId+at]',
    deletion: 'scope',
  })
  const minute = { id: 92, sessionId: 'saved', at: 1200, kind: 'todo', text: '資料を送る', answer: '' }
  try {
    await old.table('sessions').add({ ...session('saved', 0), endedAt: 2000, folderId: 'f' })
    await old.table('folders').add({ id: 'f', name: '仕事', key: '仕事' })
    await old.table('minutes').add(minute)
  } finally {
    old.close()
  }
  const interrupted = new AppDB(db.name)
  interrupted.version(5).upgrade((tx) => tx.abort())
  try {
    await expect(interrupted.open()).rejects.toThrow()
  } finally {
    interrupted.close()
  }
  await db.open()
  expect(await db.minutes.get(92)).toEqual(minute)
  expect((await db.sessions.get('saved'))?.folderId).toBe('f')
  expect((await db.folders.get('f'))?.name).toBe('仕事')
  const draft = {
    createdAt: 0,
    title: '日程を確認',
    category: '個人' as const,
    urgent: false,
    due: null,
    status: 'open' as const,
    revision: 1,
  }
  await db.tasks.bulkAdd([
    { ...draft, id: 'one' },
    { ...draft, id: 'two' },
  ])
  const linked = { ...draft, sessionId: 'saved', minuteId: 92 }
  await db.tasks.add({ ...linked, id: 'first' })
  await expect(db.tasks.add({ ...linked, id: 'second' })).rejects.toMatchObject({ name: 'ConstraintError' })
  expect(await db.tasks.count()).toBe(3)
})
it('rejects stale task changes after completion and reopening, including removal', async () => {
  const task = {
    id: 'task1',
    title: '資料確認',
    category: '仕事' as const,
    urgent: false,
    due: null,
    createdAt: 10,
    status: 'open' as const,
    revision: 1,
  }
  const active = () => true
  await db.tasks.add(task)
  expect(await changeTask(db, task, 'done', active)).toBe('saved')
  const done = await db.tasks.get(task.id)
  expect(await changeTask(db, done!, 'reopen', active)).toBe('saved')
  expect(await changeTask(db, task, 'remove', active)).toBe('changed')
  expect(await db.tasks.get(task.id)).toMatchObject({ status: 'open', revision: 3 })
})
it('keeps the source identity through identical late minutes and prevents stale re-promotion', async () => {
  const active = () => true
  await db.sessions.add({ ...session('saved', 0), endedAt: 2000 })
  const minute = { sessionId: 'saved', at: 1000, kind: 'todo' as const, text: '提出', answer: '' }
  const minuteId = (await db.minutes.add({ ...minute }))!
  const original = { minuteId, sessionId: 'saved', revision: 0 }
  expect(await changeAction(db, original, 'promote', active)).toBe('saved')
  const task = (await db.tasks.toArray())[0]!
  expect(await appendMinutesIfSaved(db, [minute])).toBe(true)
  const sources = await db.minutes.toArray()
  expect(sources).toHaveLength(2)
  expect(await db.tasks.toArray()).toEqual([task])
  expect(await changeTask(db, task, 'remove', active)).toBe('saved')
  expect(await changeAction(db, original, 'promote', active)).toBe('changed')
  const revision = (await db.minutes.get(minuteId))!.revision!
  expect(revision).toBeGreaterThan(0)
  expect(await changeAction(db, { ...original, revision }, 'promote', active)).toBe('saved')
  expect(await changeTask(db, task, 'done', active)).toBe('changed')
  const replacement = (await db.tasks.toArray())[0]!
  expect(replacement.id).not.toBe(task.id)
  expect(replacement).toMatchObject({ minuteId, status: 'open' })
  expect(await db.minutes.get(sources[1]!.id!)).toEqual(sources[1])
})
it.each([
  ['Asia/Tokyo', 'America/Los_Angeles', 22.75],
  ['America/Los_Angeles', 'Asia/Tokyo', 5.75],
] as const)('recalculates midnight moving from %s to %s on the same date', (from, to, hours) => {
  const original = process.env.TZ
  const at = Date.parse('2026-11-01T09:15:00Z')
  vi.useFakeTimers({ now: at, toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const update = vi.fn()
  let watch: ReturnType<typeof watchDailyUsage> | undefined
  try {
    process.env.TZ = from
    watch = watchDailyUsage(db, Date.now, update)
    process.env.TZ = to
    watch.refreshIfNeeded()
    update.mockClear()
    vi.advanceTimersByTime(hours * 3600000 - 1)
    expect(update).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(update).toHaveBeenCalledExactlyOnceWith(undefined)
    watch.dispose()
    update.mockClear()
    vi.advanceTimersByTime(48 * 3600000)
    expect(update).not.toHaveBeenCalled()
  } finally {
    watch?.dispose()
    vi.useRealTimers()
    if (original === undefined) delete process.env.TZ
    else process.env.TZ = original
  }
})
it('validates task text, dates and category and rejects expired writes atomically', async () => {
  const draft = { title: '整理', category: '仕事' as const, urgent: true, due: '2028-02-29' }
  for (const invalid of [{ due: '2026-02-29' }, { title: '\u200b' }, { title: '\n' }, { title: 'あ'.repeat(2001) }]) {
    expect(await createTask(db, { ...draft, ...invalid }, () => true)).toBe('invalid')
  }
  await expect(createTask(db, draft, vi.fn().mockReturnValueOnce(true).mockReturnValue(false))).rejects.toThrow(
    'expired',
  )
  expect(await db.tasks.count()).toBe(0)
  expect(await createTask(db, draft, () => true)).toBe('saved')
  const row = (await db.tasks.toArray())[0]!
  await db.deletion.put({ scope: 'all', id: 'pending' })
  expect(await changeTask(db, row, 'remove', () => true)).toBe('changed')
  expect(await db.tasks.get(row.id)).toEqual(row)
})
it('cleans controls on promotion without changing the original or splitting emoji', async () => {
  await db.sessions.add({ ...session('a', 0), endedAt: 10 })
  const text = '確認\u200e\n👩‍💻 \u0001 A\u0085B'
  const minuteId = (await db.minutes.add({ sessionId: 'a', text, answer: '', at: 5, kind: 'todo' }))!
  expect(await changeAction(db, { sessionId: 'a', minuteId, revision: 0 }, 'promote', () => true)).toBe('saved')
  expect((await db.tasks.toArray())[0]?.title).toBe('確認 👩‍💻 A B')
  expect((await db.minutes.get(minuteId))?.text).toBe(text)
})

import { initialRecapSettings, type Recap } from '../src/recap'
import { acceptAction, publishRecap, savePreferences, validTemplate } from '../src/recap-store'

describe('saved recaps', () => {
  const active = () => true
  const snapshot = { sessionId: 's', revision: 0, generation: undefined, settingsVersion: 0 }
  const recap: Recap = {
    sessionId: 's',
    at: 10,
    generation: 'a',
    revision: 0,
    count: 1,
    template: { id: 'general', version: 1, name: '会話の要点' },
    style: '標準',
    points: [{ kind: 'action', text: '資料を送る', sources: [{ id: 4, start: 0, quote: '資料' }] }],
  }
  beforeEach(async () => {
    await db.sessions.add({ ...session('s', 0), endedAt: 5 })
    await db.segments.add({ id: 4, sessionId: 's', text: '資料を送ります', speaker: 'self', at: 2 })
  })
  it('keeps a single winner, rechecks evidence and rolls back cancellation', async () => {
    const other = { ...recap, generation: 'b' }
    expect(await Promise.all([recap, other].map((r) => publishRecap(db, snapshot, r, active)))).toEqual([true, false])
    const second = { ...snapshot, generation: 'a' }
    let checks = 0
    await expect(publishRecap(db, second, other, () => ++checks === 1)).rejects.toThrow()
    expect((await sessionDetail(db, 's'))?.recap).toEqual(recap)
    await db.segments.update(4, { editedText: 'ファイルを送る' })
    expect(await publishRecap(db, second, other, active)).toBe(false)
  })
  it('keeps accepted minutes and linked tasks on regeneration and correction', async () => {
    await db.recaps.add(recap)
    expect(await Promise.all([1, 2].map(() => acceptAction(db, recap, 0, false, active)))).toEqual([
      'added',
      'existing',
    ])
    const minuteId = (await db.minutes.toArray())[0]!.id!
    await changeAction(db, { minuteId, sessionId: 's', revision: 0 }, 'promote', active)
    const tasks = await db.tasks.toArray()
    expect(tasks).toHaveLength(1)
    const next = { ...recap, generation: 'b' }
    expect(await publishRecap(db, { ...snapshot, generation: 'a' }, next, active)).toBe(true)
    expect(await acceptAction(db, recap, 0, false, active)).toBe('changed')
    expect(await acceptAction(db, next, 0, false, active)).toBe('existing')
    await saveTranscript(db, 's', 0, [], [{ id: 4, editedText: '訂正' }], active)
    expect(await db.recaps.count()).toBe(0)
    expect(await publishRecap(db, snapshot, recap, active)).toBe(false)
    expect(await db.tasks.toArray()).toEqual(tasks)
    expect(await db.minutes.count()).toBe(1)
  })
  it('preserves linked states, rename and removal through replacement and late minutes', async () => {
    await db.recaps.add(recap)
    await acceptAction(db, recap, 0, false, active)
    const minuteId = (await db.minutes.toArray())[0]!.id!
    await changeAction(db, { minuteId, sessionId: 's', revision: 0 }, 'promote', active)
    let latest = recap
    for (const op of [
      'dismiss',
      'restore',
      'done',
      'dismiss',
      'restore',
      { title: '資料を共有', category: '個人', due: '2027-01-01', urgent: true },
      'remove',
    ] as const) {
      const task = (await db.tasks.toArray())[0]!
      expect(await changeTask(db, task, op, active)).toBe('saved')
      const tasks = await db.tasks.toArray()
      const previous = await db.minutes.get(minuteId)
      const next = { ...recap, generation: crypto.randomUUID() }
      expect(await publishRecap(db, { ...snapshot, generation: latest.generation }, next, active)).toBe(true)
      await appendMinutesIfSaved(db, [{ sessionId: 's', at: 20, text: '別の行動', kind: 'todo', answer: '' }])
      expect(await acceptAction(db, next, 0, false, active)).toBe('existing')
      expect(await db.tasks.toArray()).toEqual(tasks)
      expect(await db.minutes.get(minuteId)).toEqual(previous)
      latest = next
    }
    expect((await db.minutes.get(minuteId))?.status).toBe('done')
  })
  it('keeps distinct anchors and separate actions from one turn', async () => {
    const a = recap.points[0]!
    const b = { ...a, sources: [{ id: 5, start: 0, quote: '資料' }] }
    const c = { ...a, text: '資料を確認' }
    const next = { ...recap, points: [a, b, c] }
    await db.segments.add({ sessionId: 's', id: 5, text: '資料を送る', at: 3, speaker: 'other' })
    await db.recaps.add(next)
    expect(await acceptAction(db, next, 0, false, active)).toBe('added')
    expect(await acceptAction(db, next, 1, false, active)).toBe('confirm')
    expect(await acceptAction(db, next, 1, true, active)).toBe('added')
    expect(await acceptAction(db, next, 2, false, active)).toBe('added')
    expect(await db.minutes.count()).toBe(3)
  })
  it('requires explicit separation for a matching original minute', async () => {
    await db.recaps.add(recap)
    await db.minutes.add({ sessionId: 's', at: 2, text: '資料を送る', kind: 'todo', answer: '' })
    expect(await acceptAction(db, recap, 0, false, active)).toBe('confirm')
    expect(await db.minutes.count()).toBe(1)
    expect(await acceptAction(db, recap, 0, true, active)).toBe('added')
  })
  it('rejects ambiguous templates and stale preference edits and clears data on retry', async () => {
    const draft = { name: '会話の要点\u2800', guidance: '要点' }
    expect(validTemplate(draft, initialRecapSettings)).toBe(false)
    expect(await savePreferences(db, initialRecapSettings, active)).toBe(true)
    expect(await savePreferences(db, initialRecapSettings, active)).toBe(false)
    expect(await publishRecap(db, snapshot, recap, active)).toBe(false)
    await db.recaps.add(recap)
    await db.deletion.add({ scope: 'all', id: 'retry' })
    db.close()
    await db.open()
    await deleteAllData(db, [], 'retry')
    expect(await db.recaps.count()).toBe(0)
    expect(await db.recapSettings.count()).toBe(0)
  })
  it('deletes a recap with its session and prevents stale publication', async () => {
    await db.recaps.add(recap)
    await deleteSession(db, 's')
    expect(await db.recaps.count()).toBe(0)
    expect(await publishRecap(db, snapshot, recap, active)).toBe(false)
  })
})
it('recovers from aborted v6 upgrade with v5 folder, minute and task links intact', async () => {
  const old = new Dexie(db.name)
  old.version(5).stores({
    folders: 'id,&key',
    minutes: '++id,sessionId,[sessionId+at]',
    tasks: 'id,sessionId,&minuteId',
    sessions: 'id,startedAt,endedAt,modeId,folderId',
  })
  try {
    await old.table('sessions').put({ ...session('s', 0), endedAt: 5, folderId: 'folder' })
    await old.table('folders').put({ id: 'folder', name: '仕事', key: '仕事' })
    await old.table('minutes').put({ id: 1, sessionId: 's', kind: 'todo', text: '送る', answer: '', at: 2 })
    await old.table('tasks').put({ id: 'linked', sessionId: 's', minuteId: 1, title: '資料を送る' })
  } finally {
    old.close()
  }
  const interrupted = new AppDB(db.name)
  interrupted.version(6).upgrade((tx) => tx.abort())
  try {
    await expect(interrupted.open()).rejects.toThrow()
  } finally {
    interrupted.close()
  }
  await db.open()
  expect((await db.sessions.get('s'))?.folderId).toBe('folder')
  expect((await db.folders.get('folder'))?.name).toBe('仕事')
  expect((await db.minutes.get(1))?.text).toBe('送る')
  expect((await db.tasks.get('linked'))?.minuteId).toBe(1)
  expect(await db.recaps.count()).toBe(0)
})

import { currentSources, lookup } from '../src/history'
import { grace, readPolicy, reconcile } from '../src/retention'

describe('retention', () => {
  const day = 86400000,
    now = day * 100
  const enable = { days: 30 as const, revision: undefined, active: () => true }
  const tick = (time: number) => reconcile(db, undefined, () => time)
  beforeEach(async () => {
    await db.sessions.bulkAdd([
      { ...session('old', 1), endedAt: now - 30 * day },
      { ...session('new', 1), endedAt: now - 30 * day + 1 },
      session('live', 1),
    ])
    await db.segments.add({ sessionId: 'old', at: 2, text: '見積書', speaker: 'self' })
    await db.tasks.bulkAdd(
      ['independent', 'linked'].map((id) => ({
        id,
        ...(id === 'linked' ? { sessionId: 'old' } : {}),
        title: '見積書',
        createdAt: 1,
        revision: 1,
        category: '仕事' as const,
        urgent: false,
        due: null,
        status: 'done' as const,
      })),
    )
  })
  it('§92 expires only the due source in a joined conversation, even after reopen', async () => {
    await db.segments.add({ sessionId: 'new', at: 3, speaker: 'other', text: '残す発言' })
    const rows = await listSessions(db)
    expect(await changeMerge(db, rows, 'join', () => true)).toBe('saved')
    const merged = await listSessions(db)
    expect(merged[0]?.mergeId).toBeTruthy()
    expect(merged[0]?.mergeId).toBe(merged[1]?.mergeId)
    await reconcile(db, enable, () => now)
    await tick(now + grace - 1)
    db.close()
    await db.open()
    await tick(now + grace)
    expect(await db.sessions.toCollection().primaryKeys()).toEqual(['live', 'new'])
    expect(await db.tasks.toCollection().primaryKeys()).toEqual(['independent'])
    expect((await db.segments.toArray()).map((row) => row.text)).toEqual(['残す発言'])
    expect(await changeMerge(db, merged, 'split', () => true)).toBe('changed')
  })
  it('is off by default, protects live sessions and atomically expires at the boundary across reopen', async () => {
    await tick(now + grace)
    expect(await readPolicy(db)).toBeUndefined()
    await reconcile(db, enable, () => now)
    expect((await readPolicy(db))?.pending.map((p) => p.id)).toEqual(['old'])
    await tick(now + grace - 1)
    await db.places.put({ sessionId: 'old', version: 'old', kind: 'label', label: '試験用' })
    expect(await db.sessions.count()).toBe(3)
    db.close()
    await db.open()
    await Promise.all([tick(now + grace), tick(now + grace)])
    expect(await db.sessions.toCollection().primaryKeys()).toEqual(['live', 'new'])
    expect(await db.places.count()).toBe(0)
    expect(await db.segments.count()).toBe(0)
    expect(await db.tasks.toCollection().primaryKeys()).toEqual(['independent'])
  })
  it('excludes open tasks and restarts grace when no longer protected', async () => {
    await reconcile(db, enable, () => now)
    await db.tasks.update('linked', { status: 'open' })
    await tick(now + grace)
    expect(await db.sessions.get('old')).toBeDefined()
    await db.tasks.update('linked', { status: 'done' })
    await tick(now + grace + 1)
    expect((await readPolicy(db))?.pending.find((p) => p.id === 'old')?.since).toBe(now + grace + 1)
  })
  it('cancels and rejects stale confirmations and an expired screen during commit', async () => {
    await reconcile(db, enable, () => now)
    const revision = (await readPolicy(db))?.revision
    await expect(reconcile(db, enable)).rejects.toThrow('expired')
    let n = 0
    await expect(reconcile(db, { days: 0, revision, active: () => ++n === 1 })).rejects.toThrow('expired')
    expect((await readPolicy(db))?.days).toBe(30)
    await reconcile(db, { days: 0, revision, active: () => true })
    await tick(now + grace)
    expect(await db.sessions.count()).toBe(3)
    expect(await readPolicy(db)).toBeUndefined()
    await db.deletion.add({ scope: 'all', id: 'delete' })
    await expect(reconcile(db, enable)).rejects.toThrow('deleting')
    await deleteAllData(db, [], 'delete')
    expect(await readPolicy(db)).toBeUndefined()
  })

  it('retention grants one extra grace after a long gap without postponing forever', async () => {
    await reconcile(db, enable, () => now)
    await tick(now + 8 * day)
    expect((await readPolicy(db))?.pending.find((p) => p.id === 'old')?.since).toBe(now + 8 * day)
    await tick(now + 16 * day)
    expect(await db.sessions.get('old')).toBeUndefined()
  })
  it('retention does not immediately expire after a six day forward clock adjustment', async () => {
    await reconcile(db, enable, () => now)
    await tick(now + day)
    await tick(now + 2 * day)
    await tick(now + 8 * day)
    expect(await db.sessions.get('old')).toBeDefined()
    expect((await readPolicy(db))?.pending.find((p) => p.id === 'old')?.since).toBe(now + 8 * day)
  })
  it('resets on time jumps and rolls back cascading deletes on failure', async () => {
    await reconcile(db, enable, () => now)
    const later = now + 365 * day
    await tick(later)
    expect((await readPolicy(db))?.pending[0]?.since).toBe(later)
    await tick(later - day)
    expect((await readPolicy(db))?.pending[0]?.since).toBe(later - day)
    await tick(later - day + grace - 1)
    const fail = vi.spyOn(db.retention, 'put').mockRejectedValueOnce(new Error('failure'))
    await expect(tick(later - day + grace)).rejects.toThrow('failure')
    fail.mockRestore()
    expect(await db.sessions.count()).toBe(3)
    expect(await db.tasks.count()).toBe(2)
    expect(await db.segments.count()).toBe(1)
  })
  it('expires before lookup and invalidates previous hits', async () => {
    const search = () => lookup(db, '見積書', new AbortController().signal)
    const hits = (await search()).hits.filter((h) => h.kind === 'speech')
    expect(hits.length).toBe(1)
    const start = Date.now() - grace
    await reconcile(db, enable, () => start)
    await tick(start + grace - 1000)
    expect((await search()).hits.some((h) => h.kind === 'speech')).toBe(false)
    expect(await currentSources(db, hits)).toEqual([])
  })
})
it('keeps existing v6 data and unlimited retention after interrupted upgrade', async () => {
  const old = new Dexie(db.name)
  old.version(6).stores({ sessions: 'id,startedAt,endedAt,modeId,folderId', recaps: 'sessionId' })
  await old.table('sessions').add({ ...session('s', 0), endedAt: 1 })
  await old.table('recaps').add({ sessionId: 's', generation: 'old' })
  old.close()
  const interrupted = new AppDB(db.name)
  interrupted.version(7).upgrade((tx) => tx.abort())
  await expect(interrupted.open()).rejects.toThrow()
  interrupted.close()
  await db.open()
  await reconcile(db)
  expect(await readPolicy(db)).toBeUndefined()
  expect(await db.sessions.count()).toBe(1)
  expect((await db.recaps.get('s'))?.generation).toBe('old')
})
describe('retention safeguards', () => {
  const day = 86400000,
    at = 100 * day
  const enable = { days: 30 as const, revision: undefined, active: () => true }
  it('counts from the later timestamp after a clock reversal during recording', async () => {
    await db.sessions.add({ ...session('s', at), endedAt: at - day })
    await reconcile(db, enable, () => at + 29 * day)
    expect((await readPolicy(db))?.pending).toHaveLength(0)
    await reconcile(db, undefined, () => at + 30 * day)
    expect((await readPolicy(db))?.pending).toHaveLength(1)
  })
  it('restarts grace after promoting or reopening and completing between scans', async () => {
    await db.sessions.add({ ...session('s', 1), endedAt: 2 })
    const minuteId = await db.minutes.add({ sessionId: 's', kind: 'todo', at: 2, text: '連絡', answer: '' })
    await reconcile(db, enable, () => at)
    if (!minuteId) throw new Error('missing minute')
    await changeAction(db, { sessionId: 's', minuteId, revision: 0 }, 'promote', () => true)
    for (const now of [at + grace, at + 2 * grace]) {
      const task = (await db.tasks.toArray())[0]!
      if (task.status === 'done') await changeTask(db, task, 'reopen', () => true)
      expect((await readPolicy(db))?.pending).toEqual([])
      await changeTask(db, (await db.tasks.toArray())[0]!, 'done', () => true)
      await reconcile(db, undefined, () => now)
      expect((await readPolicy(db))?.pending[0]?.since).toBe(now)
    }
  })
  it('clears scheduled removals on extension from a second handle', async () => {
    await db.sessions.add({ ...session('s', 1), endedAt: at - 45 * day })
    await reconcile(db, enable, () => at)
    const other = new AppDB(db.name)
    try {
      await reconcile(other, { ...enable, days: 90, revision: (await readPolicy(other))?.revision }, () => at)
      await reconcile(db, undefined, () => at + grace)
      expect((await readPolicy(db))?.pending).toEqual([])
      expect(await db.sessions.count()).toBe(1)
    } finally {
      other.close()
    }
  })
})
it('reserves the retention extension after a minor clock reversal before the deadline', async () => {
  const day = 86400000,
    start = Date.now()
  await db.sessions.add({ ...session('s', 1), endedAt: 2 })
  await reconcile(db, { days: 30, revision: undefined, active: () => true }, () => start)
  await reconcile(db, undefined, () => start + day)
  await reconcile(db, undefined, () => start + day - 3600000)
  expect((await readPolicy(db))?.pending[0]).toEqual({ id: 's', end: 2, since: start })
  await reconcile(db, undefined, () => start + 10 * day)
  expect((await readPolicy(db))?.pending[0]?.extended).toBe(true)
  expect(await db.sessions.count()).toBe(1)
})

describe('post-session processing (§34)', () => {
  const request = { id: 'job', destination: 'generation', sessionCap: 3 }
  async function finish(calls = 0) {
    await db.sessions.add({ ...session('s', 0), llmCalls: calls })
    await db.segments.add({ sessionId: 's', at: 1, text: 'えっと、発言', speaker: 'self' })
    await finalizeSession(db, 's', 2, undefined, request)
    return (await db.sessions.get('s'))?.post
  }
  it('keeps one job at the first End and invalidates it on correction', async () => {
    const post = await finish()
    expect(post).toMatchObject({ id: 'job', phase: 'queued', revision: 0, spent: 0, destination: 'generation' })
    expect(await finalizeSession(db, 's', 3, undefined, { ...request, id: 'duplicate' })).toBe('already')
    expect((await db.sessions.get('s'))?.post).toEqual(post)
    expect(await saveTranscript(db, 's', 0, [], [{ id: 1, editedText: '訂正' }], () => true)).toBe('saved')
    expect((await db.sessions.get('s'))?.post).toBeUndefined()
  })
  it('retains only local preparation if the last live slot was already taken', async () => {
    const post = await finish(3)
    expect(post?.phase).toBe('queued')
    expect(post?.destination).toBeUndefined()
  })
  it('explains disabled minutes even when the live cap is exhausted', async () => {
    await db.sessions.add({ ...session('s', 0), llmCalls: 3 })
    await db.segments.add({ sessionId: 's', at: 1, text: '発言', speaker: 'self' })
    await finalizeSession(db, 's', 2, undefined, { id: 'job', sessionCap: 3, localReason: '議事録がオフ' })
    expect((await db.sessions.get('s'))?.post).toMatchObject({ message: '議事録がオフ', destination: undefined })
  })
  it('never schedules cue-only or recovered historical rows', async () => {
    await db.sessions.add(session('s', 0))
    await db.cues.add({
      sessionId: 's',
      at: 1,
      text: 'ヒント',
      label: '例',
      trigger: '発言',
      kind: 'cue',
      quiet: false,
    })
    await finalizeSession(db, 's', 2, undefined, request)
    expect((await db.sessions.get('s'))?.post).toBeUndefined()
    await db.sessions.add(session('old', 0))
    await db.segments.add({ sessionId: 'old', at: 1, text: '発言', speaker: 'other' })
    await finalizeSession(db, 'old', 2)
    expect((await db.sessions.get('old'))?.post).toBeUndefined()
  })
  it('reserves the daily slot and dispatch marker together, never on refusal', async () => {
    await finish()
    const mark = vi.fn(async () => {
      await db.sessions.update('s', { 'post.spent': 1 })
      throw new Error('stopped')
    })
    const reserve = (limit: number) =>
      takeDailyCall(
        db,
        () => 5,
        () => limit,
        undefined,
        { recapSources: async () => true, markDispatch: mark },
      )
    expect((await reserve(0)).ok).toBe(false)
    expect(mark).not.toHaveBeenCalled()
    await expect(reserve(1)).rejects.toThrow('stopped')
    expect((await usageOn(db, 5)).llmCalls).toBe(0)
    expect((await db.sessions.get('s'))?.post?.spent).toBe(0)
  })
})

import { capturePlace, configurePlaces, consent, editPlace } from '../src/place'

describe('places (§35)', () => {
  const active = () => true
  it('upgrades v7 without opting in or losing conversations', async () => {
    const old = new Dexie(db.name)
    old.version(7).stores({ sessions: 'id,startedAt,endedAt,modeId,folderId', retention: 'id' })
    await old.table('sessions').add(session('s', 0))
    old.close()
    await db.open()
    expect(await consent(db)).toBeUndefined()
    expect(await db.sessions.count()).toBe(1)
    expect(await db.places.count()).toBe(0)
  })
  it('rejects stale edits and invalid labels and clears the consent only on full erase', async () => {
    await db.sessions.add({ ...session('s', 0), endedAt: 1 })
    await configurePlaces(db, 'enable', active)
    expect(await editPlace(db, 's', undefined, '会議室', active)).toBe(true)
    expect(await editPlace(db, 's', undefined, '上書き', active)).toBe(false)
    const version = (await db.places.get('s'))?.version
    await expect(editPlace(db, 's', version, 'あ'.repeat(81), active)).rejects.toThrow()
    await configurePlaces(db, 'disable', active)
    expect((await db.places.get('s'))?.kind).toBe('label')
    await configurePlaces(db, 'enable', active)
    await configurePlaces(db, 'clear', active)
    expect(await db.places.count()).toBe(0)
    expect(await consent(db)).toBeTruthy()
    expect(await editPlace(db, 's', version, '旧版', active)).toBe(false)
    await editPlace(db, 's', undefined, '試験場', active)
    await deleteAllData(db)
    expect(await consent(db)).toBeUndefined()
    expect(await db.places.count()).toBe(0)
  })
  it.each(['empty', 'delete'] as const)('clears places on %s', async (kind) => {
    await db.sessions.add(session('s', 0))
    await configurePlaces(db, 'enable', active)
    await capturePlace(
      db,
      's',
      (await consent(db)) ?? '',
      async () => ({ latitude: 0, longitude: -180 }),
      new AbortController().signal,
      active,
    )
    expect(await db.places.get('s')).toMatchObject({ latitude: 0, longitude: -180 })
    if (kind === 'empty') await finalizeSession(db, 's', 1)
    else await deleteSession(db, 's')
    expect(await db.places.count()).toBe(0)
  })
  it.each(['denied', 'invalid', 'missing'])('stores no raw response for %s', async (reason) => {
    await db.sessions.add(session('s', 0))
    await configurePlaces(db, 'enable', active)
    await capturePlace(
      db,
      's',
      (await consent(db)) ?? '',
      async () => {
        if (reason === 'denied') throw new Error('sensitive')
        return reason === 'invalid' ? { latitude: 91, longitude: 0 } : null
      },
      new AbortController().signal,
      active,
    )
    expect(await db.places.get('s')).toEqual({ sessionId: 's', kind: 'unavailable', version: expect.any(String) })
  })
})
it.each([-90, 90])('accepts latitude %s despite a wall clock reversal within the deadline', async (latitude) => {
  await db.sessions.add(session('s', 0))
  await configurePlaces(db, 'enable', () => true)
  const generation = await consent(db)
  const clock = vi.spyOn(Date, 'now').mockReturnValue(50000)
  try {
    await capturePlace(
      db,
      's',
      generation ?? '',
      async () => {
        clock.mockReturnValue(1000)
        return { latitude, longitude: 0 }
      },
      new AbortController().signal,
      () => true,
    )
    expect(await db.places.get('s')).toMatchObject({ latitude, longitude: 0 })
  } finally {
    clock.mockRestore()
  }
})

it.each(['elapsed', 'sleep'])('discards expired locations before delayed timers run (%s)', async (kind) => {
  await db.sessions.add(session('s', 0))
  await configurePlaces(db, 'enable', () => true)
  const generation = await consent(db)
  const wall = vi.spyOn(Date, 'now').mockReturnValue(10000)
  const elapsed = vi.spyOn(performance, 'now').mockReturnValue(10)
  try {
    await capturePlace(
      db,
      's',
      generation ?? '',
      async () => {
        wall.mockReturnValue(kind === 'elapsed' ? 1 : 18000)
        elapsed.mockReturnValue(kind === 'elapsed' ? 8010 : 10)
        return { latitude: 0, longitude: 0 }
      },
      new AbortController().signal,
      () => true,
    )
    expect((await db.places.get('s'))?.kind).toBe('unavailable')
  } finally {
    wall.mockRestore()
    elapsed.mockRestore()
  }
})

import { chatPage, lifetimeMs, purgeChats, saveChat } from '../src/chat-history'

describe('§68 chat history', () => {
  const turn = { question: '朝', answer: { text: '昼', code: 'const n=1' } }
  const ok = () => {}
  it('upgrades v11, reopens and expires individual answers exactly after 48 hours', async () => {
    const old = new Dexie(db.name)
    old.version(11).stores({ sessions: 'id, startedAt, endedAt, modeId, folderId', deletion: 'scope', noteEpoch: 'id' })
    await old.table('sessions').add(session('prior', 1))
    old.close()
    expect(await db.sessions.count()).toBe(1)
    const at = new Date(2026, 11, 15, 23, 59, 59).getTime()
    await saveChat(db, turn, at, '', ok)
    await saveChat(db, { ...turn, question: '次' }, at + 1000, '', ok)
    db.close()
    await db.open()
    expect(await chatPage(db, at + lifetimeMs - 1, 0)).toMatchObject([{ question: '次' }, turn])
    expect(await chatPage(db, at + lifetimeMs, 0)).toMatchObject([{ question: '次' }])
    expect(await purgeChats(db, at + lifetimeMs)).toBe(1)
    await deleteAllData(db)
    expect(await db.chats.count()).toBe(0)
    await expect(saveChat(db, turn, at, '', ok)).rejects.toThrow()
    expect(await db.chats.count()).toBe(0)
  })
  it('rolls back cancellation after insert and rejects pending erase and privacy changes', async () => {
    let n = 0
    await expect(
      saveChat(db, turn, 1, '', () => {
        if (++n === 3) throw new Error()
      }),
    ).rejects.toThrow()
    expect(n).toBe(3)
    for (const scope of ['privacy', 'all'] as const) {
      await db.deletion.put({ scope, id: 'pending' })
      await expect(saveChat(db, turn, 2, '', ok)).rejects.toThrow()
      await db.deletion.delete(scope)
    }
    expect(await db.chats.count()).toBe(0)
  })
})

it('§68 aborts a pending insert even after the final validation', async () => {
  const signal = new AbortController()
  let count = 0
  await expect(
    saveChat(
      db,
      { question: '質問', answer: { text: '例' } },
      1,
      '',
      () => {
        if (++count === 3) signal.abort()
      },
      signal.signal,
    ),
  ).rejects.toThrow()
  expect(count).toBe(3)
  expect(await db.chats.count()).toBe(0)
})

describe('§75 folder overview invalidation', () => {
  const active = () => true
  const source = { id: 'source', name: '朱', key: '朱' }
  const destination = { id: 'destination', name: '青', key: '青' }
  const row = { ...session('S', 1), endedAt: 2, folderId: source.id }
  beforeEach(async () => {
    await db.folders.bulkAdd([source, destination])
    await db.sessions.add(row)
    await db.segments.add({ id: 1, at: 1, sessionId: row.id, speaker: 'other', text: '元の発言' })
    for (const folder of [source, destination])
      await db
        .table('overviews')
        .add({ folderId: folder.id, generation: crypto.randomUUID(), points: [{ text: '古い概要' }] })
  })
  it.each(['edit', 'move', 'delete', 'remove folder', 'retention', 'erase'])(
    'clears affected overviews on %s',
    async (why) => {
      if (why === 'edit')
        expect(await saveTranscript(db, row.id, 0, [], [{ id: 1, editedText: '訂正後' }], active)).toBe('saved')
      if (why === 'move')
        expect(await changeFolder(db, { type: 'move', destination, rows: [row] }, active)).toBe('saved')
      if (why === 'delete') await deleteSession(db, row.id)
      if (why === 'remove folder')
        expect(await changeFolder(db, { type: 'delete', before: source }, active)).toBe('saved')
      if (why === 'erase') await deleteAllData(db)
      if (why === 'retention') {
        const now = 86400000 * 40
        await reconcile(db, { days: 30, revision: undefined, active }, () => now)
        await reconcile(db, undefined, () => now + grace - 1)
        await reconcile(db, undefined, () => now + grace)
        expect(await db.sessions.get(row.id)).toBeUndefined()
      }
      expect(await db.table('overviews').toCollection().primaryKeys()).toEqual(
        ['erase', 'move'].includes(why) ? [] : [destination.id],
      )
    },
  )
  it('keeps both overviews on a stale move', async () => {
    expect(await changeFolder(db, { type: 'move', destination, rows: [{ ...row, title: '古い題名' }] }, active)).toBe(
      'changed',
    )
    expect(await db.table('overviews').count()).toBe(2)
  })
})

it('§75 opens a v12 folder and chat without creating an overview', async () => {
  const old = new Dexie(db.name)
  old.version(12).stores({ folders: 'id,&key', chats: 'id,at', sessions: 'id,startedAt,endedAt,modeId,folderId' })
  const folder = { id: 'f', name: '予定', key: '予定' }
  const chat = { id: 'c', at: 123, messages: [] }
  await old.table('folders').add(folder)
  await old.table('chats').add(chat)
  await old.table('sessions').add({ ...session('s', 100), endedAt: 200, folderId: 'f' })
  old.close()
  expect(await db.overviews.count()).toBe(0)
  expect(await db.folders.get('f')).toEqual(folder)
  expect(await db.chats.get('c')).toEqual(chat)
  expect(await db.sessions.where('folderId').equals('f').primaryKeys()).toEqual(['s'])
})
describe('§92 reversible session merging', () => {
  const makeRows = async () => {
    const rows = ['a', 'b', 'c'].map((id, i) => ({
      ...session(id, 100 * i),
      endedAt: 100 * i + 90,
      title: '会話' + id,
    }))
    await db.sessions.bulkAdd(rows)
    return rows
  }
  const active = () => true
  it.each(['missing', 'renamed', 'live', 'wipe', 'closed', 'revision'] as const)(
    'rejects stale choices on %s without partial changes',
    async (why) => {
      const rows = await makeRows()
      if (why === 'missing') await deleteSession(db, 'b')
      if (why === 'renamed') await db.sessions.update('b', { title: '別の名前' })
      if (why === 'live') await db.sessions.update('b', { endedAt: null })
      if (why === 'wipe') await db.deletion.put({ scope: 'all', id: 'wipe' })
      if (why === 'revision') await db.sessions.update('b', { transcriptRevision: 1 })
      expect(await changeMerge(db, rows, 'join', () => why !== 'closed')).toBe('changed')
      expect((await db.sessions.toArray()).every((row) => !row.mergeId)).toBe(true)
    },
  )
  it('serializes competing merges and preserves all source rows', async () => {
    const rows = await makeRows()
    const outcomes = await Promise.all([
      changeMerge(db, rows.slice(0, 2), 'join', active),
      changeMerge(db, rows.slice(1), 'join', active),
    ])
    expect(outcomes.sort()).toEqual(['changed', 'saved'])
    const linked = (await db.sessions.toArray()).filter((row) => row.mergeId)
    expect(linked).toHaveLength(2)
    expect(linked[0]?.mergeId).toBe(linked[1]?.mergeId)
    expect(await changeMerge(db, linked, 'split', active)).toBe('saved')
    expect(await db.sessions.toArray()).toEqual(rows)
  })
  it('keeps the original dates, corrections and independent deletion', async () => {
    const rows = await makeRows()
    await db.segments.add({ sessionId: 'a', at: 10, speaker: 'self', text: '旧', editedText: '訂正' })
    await db.segments.add({ sessionId: 'b', at: 120, speaker: 'other', text: '次' })
    expect(await changeMerge(db, rows, 'join', active)).toBe('saved')
    expect((await db.sessions.toArray()).map((r) => r.endedAt)).toEqual([90, 190, 290])
    expect(await db.segments.count()).toBe(2)
    expect((await sessionDetail(db, 'a'))?.segments[0]?.editedText).toBe('訂正')
    await deleteSession(db, 'a')
    expect(await db.segments.count()).toBe(1)
    expect((await sessionDetail(db, 'b'))?.segments[0]?.text).toBe('次')
    expect((await db.sessions.get('b'))?.mergeId).toBeTruthy()
  })
})

it.each(['one', 'all', 'empty'])('§94 clears temporary meeting text on deletion %s', async (kind) => {
  await createSession(db, session('a', 1000))
  await db.meetings.add({
    sessionId: 'a',
    startedAt: 1000,
    generation: 'fixture',
    day: localDay(1000),
    zone: 'UTC',
    text: '合成の予定',
  })
  if (kind === 'one') await deleteSession(db, 'a')
  if (kind === 'all') await deleteAllData(db)
  if (kind === 'empty') expect(await finalizeSession(db, 'a', 2000)).toBe('deleted')
  expect(await db.meetings.count()).toBe(0)
})

it.each(['saved', 'empty', 'recover', 'persistent', 'abort end'])(
  '§94 isolates failed meeting cleanup from finalization %s',
  async (kind) => {
    await createSession(db, session('old', 1000))
    if (kind !== 'empty')
      await appendSegments(db, [{ sessionId: 'old', at: 1100, text: '会話記録', speaker: 'other' }], 1100)
    await db.meetings.add({
      sessionId: 'old',
      startedAt: 1000,
      generation: 'fixture',
      day: localDay(1000),
      zone: 'UTC',
      text: '合成の予定',
    })
    let attempts = 0
    const fail = () => {
      if (++attempts === 1 || kind === 'persistent') throw new Error('cleanup')
    }
    const end = () => {
      throw new Error('end')
    }
    db.meetings.hook('deleting', fail)
    try {
      if (kind === 'abort end') {
        db.sessions.hook('updating', end)
        try {
          await expect(finalizeSession(db, 'old', 2000)).rejects.toThrow('end')
        } finally {
          db.sessions.hook('updating').unsubscribe(end)
        }
        expect(attempts).toBe(0)
        expect((await db.meetings.get('old'))?.text).toBe('合成の予定')
        return
      }
      if (kind === 'recover') {
        await createSession(db, session('new', 2000))
        expect((await recoverSessions(db, 2001))?.id).toBe('new')
      } else expect(await finalizeSession(db, 'old', 2000)).toBe(kind === 'empty' ? 'deleted' : 'saved')
      if (kind === 'empty') expect(await db.sessions.get('old')).toBeUndefined()
      else expect((await db.sessions.get('old'))?.endedAt).toBe(kind === 'recover' ? 1100 : 2000)
      expect(attempts).toBe(2)
      if (kind === 'persistent') expect((await db.meetings.get('old'))?.text).toBe('')
      else expect(await db.meetings.get('old')).toBeUndefined()
    } finally {
      db.meetings.hook('deleting').unsubscribe(fail)
    }
  },
)

describe('§119 session-only notes', () => {
  it('keeps notes through a stale checkpoint, recovery and a silent End until deletion', async () => {
    const row = session('notes', 1)
    await createSession(db, row)
    await appendSessionNote(db, row.id, 'first')
    await checkpoint(db, row.id, row, 2)
    expect((await recoverSessions(db, 3))?.ringNotes).toEqual(['first'])
    await finalizeSession(db, row.id, 4)
    expect((await sessionDetail(db, row.id))?.session.ringNotes).toEqual(['first'])
    await expect(appendSessionNote(db, row.id, 'late')).rejects.toThrow()
    await deleteSession(db, row.id)
    await expect(appendSessionNote(db, row.id, 'missing')).rejects.toThrow()
    expect(await db.sessions.count()).toBe(0)
  })
  it('serializes concurrent appends at the limit and never replaces older notes', async () => {
    const saved = Array<string>(49).fill('prior')
    await createSession(db, { ...session('notes', 1), ringNotes: saved })
    await expect(appendSessionNote(db, 'notes', 'x'.repeat(401))).rejects.toThrow()
    const results = await Promise.allSettled(['first', 'second'].map((s) => appendSessionNote(db, 'notes', s)))
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected'])
    expect((await db.sessions.get('notes'))?.ringNotes).toEqual([...saved, 'first'])
  })
})
